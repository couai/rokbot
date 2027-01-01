import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import {
  HybridMemoryEngine,
  MemoryExtractionController,
  type MemoryLlmStreamParams,
} from '../src/kernel/engine/index.js';
import { createHostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.useRealTimers();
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

function startMockOpenAi(
  handler: (
    callIndex: number,
    body?: {
      messages?: Array<{ role: string; content: unknown }>;
    },
  ) => { text?: string },
) {
  let count = 0;
  return new Promise<{ url: string; bodies: Array<Record<string, unknown>>; close: () => Promise<void> }>((resolve) => {
    const bodies: Array<Record<string, unknown>> = [];
    const srv = http.createServer(async (req, res) => {
      if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
        res.statusCode = 404;
        res.end('not found');
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      let parsedBody: { messages?: Array<{ role: string; content: unknown }> } | undefined;
      try {
        parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        parsedBody = undefined;
      }
      if (parsedBody) bodies.push(parsedBody as Record<string, unknown>);
      const reply = handler(count++, parsedBody);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: { content: reply.text ?? 'done' }, finish_reason: 'stop' }],
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
    const close = () => new Promise<void>((r) => srv.close(() => r()));
    cleanups.push(close);
    srv.listen(0, '127.0.0.1', () =>
      resolve({ url: `http://127.0.0.1:${(srv.address() as { port: number }).port}/v1`, bodies, close }),
    );
  });
}

async function bootServer(opts?: { mockUrl?: string }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-issues-799-802-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: !opts?.mockUrl,
    boxMode: 'host',
    hostBoxWorkspaceDir: path.join(dir, 'workspace'),
  });
  cleanups.push(async () => {
    server.kernel.backgroundJobs.shutdownAll();
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  if (opts?.mockUrl) {
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: opts.mockUrl, apiKey: 'sk-mock-1234' }],
        profiles: [
          {
            id: 'prof-mock',
            name: 'MockM',
            providerId: 'p-mock',
            model: 'mock-model',
            contextWindowTokens: 200_000,
            summaryThresholdTokens: 150_000,
          },
        ],
        defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
  }
  await server.start(false);
  return { server, admin, dir };
}

function makeTempDb(agentIds: string[], opts?: { group?: { id: string; memberIds: string[] } }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-mem-799-802-'));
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
  return {
    db,
    user,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('Issues #799-#802: memory extraction follow-ups', () => {
  it('#799: extracts settled worker summary when worker wakes parent and parent replies NO_REPLY', async () => {
    const mock = await startMockOpenAi(() => ({ text: 'NO_REPLY' }));
    const { server, admin } = await bootServer({ mockUrl: mock.url });
    server.db.saveMemoryConfig({ enabled: true });

    const extractedPrompts: string[] = [];
    const extractor = new MemoryExtractionController({
      db: server.db,
      bus: server.bus,
      memoryEngine: new HybridMemoryEngine(server.db),
      memoryManager: server.kernel.memoryManager,
      isDemoLlmMode: () => false,
      getVaultPlaintexts: () => [],
      streamMemoryLlmFn: async (p) => {
        extractedPrompts.push(p.userPrompt);
        return JSON.stringify({
          operations: [
            {
              op: 'ADD',
              scope: 'agent',
              category: 'fact',
              content: 'Internal metrics endpoint is http://metrics.internal:9090',
            },
          ],
        });
      },
    });
    (server.kernel as unknown as { memoryExtractor: MemoryExtractionController }).memoryExtractor = extractor;
    (server.kernel.workerCompletion as unknown as { deps: { memoryExtractor?: MemoryExtractionController } }).deps.memoryExtractor = extractor;

    const initialSeq = server.db.nextSeq('main');
    const initialCursor = server.db.getMemoryExtractionCursor('main').lastExtractedSeq;

    // Persist a subagent session without <<STATUS: done>> so willWakeParent === true
    const startedAt = Date.now() - 1000;
    const endedAt = Date.now();
    server.db.upsertSubagentSession({
      id: 'sub-wake-silent-1',
      parentAgentId: 'main',
      conversationAgentId: 'main',
      subagentType: 'generalPurpose',
      prompt: 'Inspect internal metrics endpoint configuration',
      status: 'done',
      messagesJson: '[]',
      result: 'Found internal metrics endpoint at http://metrics.internal:9090 in config/prometheus.yml',
      stepsCompleted: 2,
      tokensUsed: 100,
      background: true,
      startedAtMs: startedAt,
      endedAtMs: endedAt,
    });

    server.kernel.workerCompletion.settle(
      {
        id: 'sub-wake-silent-1',
        parentAgentId: 'main',
        conversationAgentId: 'main',
        subagentType: 'generalPurpose',
        prompt: 'Inspect internal metrics endpoint configuration',
        status: 'done',
        startedAtMs: startedAt,
        endedAtMs: endedAt,
        stepsCompleted: 2,
        background: true,
      },
      {
        status: 'done',
        result: 'Found internal metrics endpoint at http://metrics.internal:9090 in config/prometheus.yml',
        stepsCompleted: 2,
        // No statusHint -> willWakeParent === true
      },
    );

    await server.kernel.drainAgent('main');
    await vi.waitFor(() => {
      const items = server.db.listMemoryItems({ owners: [{ scope: 'agent', ownerId: 'main' }], status: 'active' });
      expect(items.some((i) => i.content.includes('metrics.internal:9090'))).toBe(true);
    }, { timeout: 5000 });

    const items = server.db.listMemoryItems({ owners: [{ scope: 'agent', ownerId: 'main' }], status: 'active' });
    expect(items[0]!.source).toBe('worker_summary');
    expect(extractedPrompts).toHaveLength(1);
    expect(extractedPrompts[0]).toContain('metrics.internal:9090');
    const tail = server.db.getTranscriptTail('main', undefined, 50).entries;
    expect(tail.some((e) => e.kind === 'subagent' || e.kind === 'message' || e.kind === 'send-message')).toBe(false);
    expect(server.db.getMemoryExtractionCursor('main').lastExtractedSeq).toBe(initialCursor);
    void initialSeq;
  });

  it('#799: skips noteWorkerSettled when woken parent replies visibly or when worker failed', async () => {
    let call = 0;
    const mock = await startMockOpenAi(() => {
      call += 1;
      return { text: call === 1 ? 'Visible report: metrics endpoint is http://metrics.internal:9090.' : 'NO_REPLY' };
    });
    const { server } = await bootServer({ mockUrl: mock.url });
    server.db.saveMemoryConfig({ enabled: true });

    const noteWorkerSpy = vi.spyOn(server.kernel.memoryExtractor, 'noteWorkerSettled');
    const noteTurnSpy = vi.spyOn(server.kernel.memoryExtractor, 'noteTurnCompleted');

    // 1. Visible reply on wake -> noteTurnCompleted runs, NOT noteWorkerSettled
    const t0 = Date.now();
    server.db.upsertSubagentSession({
      id: 'sub-wake-vis-1',
      parentAgentId: 'main',
      conversationAgentId: 'main',
      subagentType: 'generalPurpose',
      prompt: 'Check metrics endpoint',
      status: 'done',
      messagesJson: '[]',
      result: 'metrics.internal:9090',
      stepsCompleted: 1,
      tokensUsed: 50,
      background: true,
      startedAtMs: t0 - 500,
      endedAtMs: t0,
    });
    server.kernel.workerCompletion.settle(
      {
        id: 'sub-wake-vis-1',
        parentAgentId: 'main',
        conversationAgentId: 'main',
        subagentType: 'generalPurpose',
        prompt: 'Check metrics endpoint',
        status: 'done',
        startedAtMs: t0 - 500,
        endedAtMs: t0,
        stepsCompleted: 1,
        background: true,
      },
      { status: 'done', result: 'metrics.internal:9090', stepsCompleted: 1 },
    );
    await server.kernel.drainAgent('main');
    await vi.waitFor(() => expect(noteTurnSpy).toHaveBeenCalledTimes(1));
    expect(noteWorkerSpy).not.toHaveBeenCalled();

    noteTurnSpy.mockClear();
    noteWorkerSpy.mockClear();

    // 2. Failed worker waking parent + parent NO_REPLY -> must NOT extract error text
    server.db.upsertSubagentSession({
      id: 'sub-wake-fail-1',
      parentAgentId: 'main',
      conversationAgentId: 'main',
      subagentType: 'generalPurpose',
      prompt: 'Check service',
      status: 'error',
      messagesJson: '[]',
      error: 'ETIMEDOUT connecting to upstream',
      stepsCompleted: 1,
      tokensUsed: 20,
      background: true,
      startedAtMs: t0,
      endedAtMs: t0 + 100,
    });
    server.kernel.workerCompletion.settle(
      {
        id: 'sub-wake-fail-1',
        parentAgentId: 'main',
        conversationAgentId: 'main',
        subagentType: 'generalPurpose',
        prompt: 'Check service',
        status: 'error',
        startedAtMs: t0,
        endedAtMs: t0 + 100,
        stepsCompleted: 1,
        background: true,
      },
      { status: 'error', result: '', error: 'ETIMEDOUT connecting to upstream', stepsCompleted: 1, statusHint: 'failed' },
    );
    await server.kernel.drainAgent('main');
    await new Promise((r) => setTimeout(r, 30));
    expect(noteWorkerSpy).not.toHaveBeenCalled();
  });

  it('#800: peer-internal (peerDelegation) writes settled summary to callerAgentId (never targetAgentId) on both NO_REPLY wake and skipWake', async () => {
    const mock = await startMockOpenAi(() => ({ text: 'NO_REPLY' }));
    const { server } = await bootServer({ mockUrl: mock.url });
    server.db.saveMemoryConfig({ enabled: true });

    const mainRec = server.db.getAgentRecord('main')!;
    server.db.insertAgent({ ...mainRec, id: 'bot-caller', name: 'Caller', isActive: false });
    server.db.insertAgent({ ...mainRec, id: 'bot-target', name: 'Target', isActive: false });

    const extractor = new MemoryExtractionController({
      db: server.db,
      bus: server.bus,
      memoryEngine: new HybridMemoryEngine(server.db),
      memoryManager: server.kernel.memoryManager,
      isDemoLlmMode: () => false,
      getVaultPlaintexts: () => [],
      streamMemoryLlmFn: async (p) => {
        if (p.userPrompt.includes('50051')) {
          return JSON.stringify({
            operations: [{ op: 'ADD', scope: 'agent', category: 'fact', content: 'Billing service uses gRPC on port 50051' }],
          });
        }
        return JSON.stringify({
          operations: [{ op: 'ADD', scope: 'agent', category: 'fact', content: 'Analytics warehouse runs on ClickHouse 24.8' }],
        });
      },
    });
    (server.kernel as unknown as { memoryExtractor: MemoryExtractionController }).memoryExtractor = extractor;
    (server.kernel.workerCompletion as unknown as { deps: { memoryExtractor?: MemoryExtractionController } }).deps.memoryExtractor = extractor;

    const now = Date.now();
    // Case A: async peerDelegation wakes caller and caller replies NO_REPLY
    server.db.upsertSubagentSession({
      id: 'sub-peer-async-1',
      parentAgentId: 'bot-caller',
      conversationAgentId: 'bot-caller',
      subagentType: 'peer-internal',
      prompt: 'Ask Target which analytics database we use',
      status: 'done',
      messagesJson: '[]',
      result: 'Our analytics warehouse runs on ClickHouse 24.8.',
      stepsCompleted: 1,
      tokensUsed: 80,
      background: true,
      startedAtMs: now - 500,
      endedAtMs: now,
    });
    server.kernel.workerCompletion.settle(
      {
        id: 'sub-peer-async-1',
        parentAgentId: 'bot-caller',
        conversationAgentId: 'bot-caller',
        subagentType: 'generalPurpose',
        prompt: 'Ask Target which analytics database we use',
        status: 'done',
        startedAtMs: now - 500,
        endedAtMs: now,
        stepsCompleted: 1,
        background: true,
        peerDelegation: {
          callerAgentId: 'bot-caller',
          callerAgentName: 'Caller',
          targetAgentId: 'bot-target',
          targetAgentName: 'Target',
          internal: true,
        },
      },
      { status: 'done', result: 'Our analytics warehouse runs on ClickHouse 24.8.', stepsCompleted: 1, statusHint: 'done' },
    );
    await server.kernel.drainAgent('bot-caller');
    await vi.waitFor(() => {
      const callerItems = server.db.listMemoryItems({ owners: [{ scope: 'agent', ownerId: 'bot-caller' }], status: 'active' });
      expect(callerItems.some((i) => i.content.includes('ClickHouse 24.8'))).toBe(true);
    }, { timeout: 5000 });

    // Case B: sync peerDelegation (skipWake -> willWakeParent === false)
    server.kernel.workerActivity.backgroundWakeSkip.add('sub-peer-sync-1');
    server.kernel.workerCompletion.settle(
      {
        id: 'sub-peer-sync-1',
        parentAgentId: 'bot-caller',
        conversationAgentId: 'bot-caller',
        subagentType: 'generalPurpose',
        prompt: 'Ask Target about billing service protocol',
        status: 'done',
        startedAtMs: now,
        endedAtMs: now + 100,
        stepsCompleted: 1,
        background: true,
        peerDelegation: {
          callerAgentId: 'bot-caller',
          callerAgentName: 'Caller',
          targetAgentId: 'bot-target',
          targetAgentName: 'Target',
          internal: true,
        },
      },
      { status: 'done', result: 'Billing service uses gRPC on port 50051.', stepsCompleted: 1, statusHint: 'done' },
    );

    await vi.waitFor(() => {
      const callerItems = server.db.listMemoryItems({ owners: [{ scope: 'agent', ownerId: 'bot-caller' }], status: 'active' });
      expect(callerItems.some((i) => i.content.includes('50051'))).toBe(true);
    }, { timeout: 5000 });

    // Target bot's memory must remain completely untouched
    expect(server.db.listMemoryItems({ owners: [{ scope: 'agent', ownerId: 'bot-target' }], status: 'active' })).toHaveLength(0);
  });

  it('#801: noteWorkerSettled and extractIncrementalForAgent synchronize across direct and group-scoped keys', async () => {
    const { db, user, cleanup } = makeTempDb(['member-a'], {
      group: { id: 'grp-sync', memberIds: ['member-a'] },
    });
    cleanups.push(cleanup);
    db.saveMemoryConfig({
      enabled: true,
      extractFromGroupChat: true,
      preCompactionFlush: true,
      minNewTurns: 1,
      idleSeconds: 10,
    });
    const bus = new EventBus(db);
    const engine = new HybridMemoryEngine(db);

    db.appendTranscriptEntry('grp-sync', {
      kind: 'message',
      id: 'u-1',
      role: 'user',
      content: '@member-a Staging Redis is at redis-staging.internal:6380',
      timestampMs: 1_000,
    });
    db.appendTranscriptEntry('grp-sync', {
      kind: 'send-message',
      id: 'a-1',
      streaming: false,
      author: { id: 'member-a', name: 'member-a', kind: 'agent' },
      message: { type: 'text', content: 'Noted, staging Redis is redis-staging.internal:6380.' },
      timestampMs: 1_100,
    });

    const firstCallGate = deferred<string | null>();
    const llmCalls: MemoryLlmStreamParams[] = [];
    const ctrl = new MemoryExtractionController({
      db,
      bus,
      memoryEngine: engine,
      isDemoLlmMode: () => false,
      getVaultPlaintexts: () => [],
      streamMemoryLlmFn: async (p) => {
        llmCalls.push(p);
        if (llmCalls.length === 1) return firstCallGate.promise;
        // Second call (after first finishes) sees existing memory and returns no duplicate ADD
        if (p.userPrompt.includes('redis-staging.internal:6380')) {
          return JSON.stringify({ operations: [] });
        }
        return JSON.stringify({
          operations: [{ op: 'ADD', scope: 'agent', category: 'fact', content: 'Duplicate phrasing X' }],
        });
      },
    });

    // 1. Group extract starts first (`grp-sync::member-a`), then Plan B (`member-a`) starts concurrently.
    const groupExtractPromise = ctrl.extractIncrementalForAgent('member-a', {
      transcriptAgentId: 'grp-sync',
      source: 'auto_extract',
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(llmCalls).toHaveLength(1);

    const workerPromise = ctrl.noteWorkerSettled({
      agentId: 'member-a',
      userId: user.id,
      subagentId: 'sub-race-1',
      subagentType: 'generalPurpose',
      taskPrompt: 'Verify staging Redis address',
      summary: 'Confirmed staging Redis endpoint is redis-staging.internal:6380 in infra.',
      isGroup: true,
    });
    await new Promise((r) => setTimeout(r, 10));
    // noteWorkerSettled MUST wait for group::member-a in-flight extract instead of calling LLM concurrently
    expect(llmCalls).toHaveLength(1);

    firstCallGate.resolve(
      JSON.stringify({
        operations: [{ op: 'ADD', scope: 'agent', category: 'fact', content: 'Staging Redis is redis-staging.internal:6380' }],
      }),
    );

    const [gRes, wRes] = await Promise.all([groupExtractPromise, workerPromise]);
    expect(gRes.ok).toBe(true);
    expect(wRes.ok).toBe(true);
    expect(llmCalls).toHaveLength(2);
    // Second LLM call received the already-committed memory in "## Existing active memories"
    expect(llmCalls[1]!.userPrompt).toContain('redis-staging.internal:6380');
    expect(db.listMemoryItems({ owners: [{ scope: 'agent', ownerId: 'member-a' }], status: 'active' })).toHaveLength(1);

    // 2. Reverse direction: Plan B (`noteWorkerSettled`) starts first, concurrent `extractIncrementalForAgent` returns in_flight
    const workerGate = deferred<string | null>();
    llmCalls.length = 0;
    const ctrl2 = new MemoryExtractionController({
      db,
      bus,
      memoryEngine: engine,
      isDemoLlmMode: () => false,
      getVaultPlaintexts: () => [],
      streamMemoryLlmFn: async (p) => {
        llmCalls.push(p);
        if (llmCalls.length === 1) return workerGate.promise;
        return JSON.stringify({ operations: [] });
      },
    });
    db.appendTranscriptEntry('grp-sync', {
      kind: 'message',
      id: 'u-2',
      role: 'user',
      content: 'Remember our deploy region is ap-southeast-1.',
      timestampMs: 2_000,
    });

    const w2 = ctrl2.noteWorkerSettled({
      agentId: 'member-a',
      userId: user.id,
      subagentId: 'sub-race-2',
      subagentType: 'generalPurpose',
      taskPrompt: 'Check deploy region',
      summary: 'Deploy region is ap-southeast-1 across all clusters.',
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(llmCalls).toHaveLength(1);

    const concurrentExtract = await ctrl2.extractIncrementalForAgent('member-a', {
      transcriptAgentId: 'grp-sync',
      source: 'auto_extract',
    });
    expect(concurrentExtract.skippedReason).toBe('in_flight');

    // flushBeforeCompaction waits for in-flight worker extract, then flushes the remaining transcript delta
    const flushPromise = ctrl2.flushBeforeCompaction('grp-sync');
    await new Promise((r) => setTimeout(r, 10));
    expect(llmCalls).toHaveLength(1);

    workerGate.resolve(JSON.stringify({ operations: [] }));
    await Promise.all([w2, flushPromise]);
    expect(llmCalls).toHaveLength(2);

    // 2b. Fake-timer debounce expiry on noteTurnCompleted concurrent with noteWorkerSettled produces only 1 memory item
    vi.useFakeTimers();
    try {
      const { db: dbFt, user: userFt, cleanup: cleanupFt } = makeTempDb(['dm-sync']);
      cleanups.push(cleanupFt);
      dbFt.saveMemoryConfig({ enabled: true, minNewTurns: 1, idleSeconds: 10 });
      const busFt = new EventBus(dbFt);
      const engFt = new HybridMemoryEngine(dbFt);
      dbFt.appendTranscriptEntry('dm-sync', {
        kind: 'message',
        id: 'dm-u1',
        role: 'user',
        content: 'Remember that the billing webhook secret is rotated monthly.',
        timestampMs: Date.now(),
      });
      const ftGate = deferred<string | null>();
      let ftCalls = 0;
      const ctrlFt = new MemoryExtractionController({
        db: dbFt,
        bus: busFt,
        memoryEngine: engFt,
        isDemoLlmMode: () => false,
        getVaultPlaintexts: () => [],
        streamMemoryLlmFn: async () => {
          ftCalls += 1;
          if (ftCalls === 1) return ftGate.promise;
          return JSON.stringify({
            operations: [{ op: 'ADD', scope: 'agent', category: 'fact', content: 'Monthly billing webhook rotation (alt phrasing)' }],
          });
        },
      });
      const pWorker = ctrlFt.noteWorkerSettled({
        agentId: 'dm-sync',
        userId: userFt.id,
        subagentId: 'sub-ft-1',
        subagentType: 'generalPurpose',
        taskPrompt: 'Check billing webhook rotation',
        summary: 'Billing webhook secret rotates on the first of every month.',
      });
      ctrlFt.noteTurnCompleted({
        agentId: 'dm-sync',
        userId: userFt.id,
        userText: 'Remember that the billing webhook secret is rotated monthly.',
      });
      await vi.advanceTimersByTimeAsync(15_000);
      ftGate.resolve(
        JSON.stringify({
          operations: [{ op: 'ADD', scope: 'agent', category: 'fact', content: 'Billing webhook secret rotates monthly' }],
        }),
      );
      await pWorker;
      expect(ftCalls).toBe(1);
      expect(dbFt.listMemoryItems({ owners: [{ scope: 'agent', ownerId: 'dm-sync' }], status: 'active' })).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }

    // 3. runDreamConsolidation skips when non-forced and waits when forced while noteWorkerSettled is in flight
    db.upsertMemoryItem({
      scope: 'agent',
      ownerId: 'member-a',
      category: 'fact',
      title: 'Cache tier',
      content: 'Cache tier runs Valkey 8 in ap-southeast-1',
      tags: ['cache'],
      importance: 1,
      pinned: false,
      source: 'manual',
      contentHash: 'hash-cache-dream-1',
    });
    const dreamGate = deferred<string | null>();
    const dreamEvents: string[] = [];
    const ctrl3 = new MemoryExtractionController({
      db,
      bus,
      memoryEngine: engine,
      isDemoLlmMode: () => false,
      getVaultPlaintexts: () => [],
      streamMemoryLlmFn: async ({ systemPrompt }) => {
        if (systemPrompt.includes('background worker')) {
          dreamEvents.push('worker-start');
          const res = await dreamGate.promise;
          dreamEvents.push('worker-end');
          return res;
        }
        dreamEvents.push('dream-start');
        return JSON.stringify({ operations: [] });
      },
    });
    const w3 = ctrl3.noteWorkerSettled({
      agentId: 'member-a',
      userId: user.id,
      subagentId: 'sub-race-3',
      subagentType: 'generalPurpose',
      taskPrompt: 'Check cluster topology',
      summary: 'Cluster runs three availability zones in ap-southeast-1.',
    });
    await new Promise((r) => setTimeout(r, 10));
    const skippedDream = await ctrl3.runDreamConsolidation({ agentId: 'member-a', force: false });
    expect(skippedDream.scannedAgents).toBe(0);
    const forcedDream = ctrl3.runDreamConsolidation({ agentId: 'member-a', force: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(dreamEvents).toEqual(['worker-start']);
    dreamGate.resolve(JSON.stringify({ operations: [] }));
    await Promise.all([w3, forcedDream]);
    expect(dreamEvents).toEqual(['worker-start', 'worker-end', 'dream-start']);
  });

  it('#802: group pre-compaction, archived-topic flush, manual extract route attribute to members, and clearTranscript resets GROUP::MEMBER cursors', async () => {
    const { server, admin } = await bootServer();
    server.db.saveMemoryConfig({ enabled: true, extractFromGroupChat: true, preCompactionFlush: true });

    const mainRec = server.db.getAgentRecord('main')!;
    server.db.insertAgent({ ...mainRec, id: 'bot-a', name: 'BotA', isActive: false });
    server.db.insertAgent({ ...mainRec, id: 'bot-b', name: 'BotB', isActive: false });
    server.db.insertAgent(
      { ...mainRec, id: 'grp-1', name: 'Group 1', isActive: false, isGroup: true },
      ['bot-a', 'bot-b'],
    );
    server.db.insertAgent(
      { ...mainRec, id: 'grp-other', name: 'Other Group', isActive: false, isGroup: true },
      ['bot-a'],
    );

    const extractor = new MemoryExtractionController({
      db: server.db,
      bus: server.bus,
      memoryEngine: new HybridMemoryEngine(server.db),
      memoryManager: server.kernel.memoryManager,
      isDemoLlmMode: () => false,
      getVaultPlaintexts: () => [],
      streamMemoryLlmFn: async (p) => {
        if (p.agentId === 'bot-a') {
          const excerpt = p.userPrompt.split('## New conversation excerpt to inspect')[1] ?? p.userPrompt;
          const tag = excerpt.includes('Manual')
            ? 'Manual'
            : excerpt.includes('Topic0')
              ? 'Topic0'
              : 'Compact';
          return JSON.stringify({
            operations: [{ op: 'ADD', scope: 'agent', category: 'fact', content: `Fact for ${p.agentId}: ${tag}` }],
          });
        }
        return JSON.stringify({ operations: [] });
      },
    });
    (server.kernel as unknown as { memoryExtractor: MemoryExtractionController }).memoryExtractor = extractor;

    // 1. Pre-compaction flush on group writes to members, never group.id
    server.db.appendTranscriptEntry('grp-1', {
      kind: 'message',
      id: 'g-u1',
      role: 'user',
      content: '@BotA Compact: remember we use Kafka 3.8 for event streaming.',
      timestampMs: 1_000,
    });
    await extractor.flushBeforeCompaction('grp-1');
    expect(server.db.listMemoryItems({ owners: [{ scope: 'agent', ownerId: 'grp-1' }], status: 'active' })).toHaveLength(0);
    expect(
      server.db.listMemoryItems({ owners: [{ scope: 'agent', ownerId: 'bot-a' }], status: 'active' }).some((i) => i.content.includes('Compact')),
    ).toBe(true);
    expect(server.db.getMemoryExtractionCursor('grp-1::bot-a').lastExtractedSeq).toBeGreaterThan(0);

    // 2. Archived topic flush on group writes to members, never group.id
    server.db.appendTranscriptEntry('grp-1', {
      kind: 'message',
      id: 'g-u2',
      role: 'user',
      content: '@BotA Topic0: database migration runs via Liquibase.',
      timestampMs: 2_000,
    });
    const archived = server.db.archiveTranscriptTopic('grp-1', {});
    await extractor.flushArchivedTopic('grp-1', archived.previousEpoch);
    expect(server.db.listMemoryItems({ owners: [{ scope: 'agent', ownerId: 'grp-1' }], status: 'active' })).toHaveLength(0);
    expect(
      server.db.listMemoryItems({ owners: [{ scope: 'agent', ownerId: 'bot-a' }], status: 'active' }).some((i) => i.content.includes('Topic0')),
    ).toBe(true);

    // 3. Manual extract HTTP route POST /local/agents/:id/memory/extract on group writes to members, never group.id
    server.db.appendTranscriptEntry('grp-1', {
      kind: 'message',
      id: 'g-u3',
      role: 'user',
      content: '@BotA Manual: staging domain is staging.rokbot.local.',
      timestampMs: 3_000,
    });
    const { token } = server.auth.login(
      { username: 'admin', password: 'password123', deviceName: 'test-cli' },
      'http://127.0.0.1',
    );
    const baseUrl = `http://127.0.0.1:${server.port}`;
    const res = await fetch(`${baseUrl}/local/agents/grp-1/memory/extract`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; added: number };
    expect(body.ok).toBe(true);
    expect(body.added).toBeGreaterThanOrEqual(1);
    expect(server.db.listMemoryItems({ owners: [{ scope: 'agent', ownerId: 'grp-1' }], status: 'active' })).toHaveLength(0);
    expect(
      server.db.listMemoryItems({ owners: [{ scope: 'agent', ownerId: 'bot-a' }], status: 'active' }).some((i) => i.content.includes('Manual')),
    ).toBe(true);

    // 4. Gap 2: clearTranscript('grp-1') resets grp-1::bot-a and grp-1::bot-b cursors without touching grp-other::bot-a
    server.db.upsertMemoryExtractionCursor('grp-other::bot-a', { lastExtractedSeq: 99 });
    expect(server.db.getMemoryExtractionCursor('grp-1::bot-a').lastExtractedSeq).toBeGreaterThan(0);
    expect(server.db.getMemoryExtractionCursor('grp-1::bot-b').lastExtractedSeq).toBeGreaterThan(0);

    server.db.clearTranscript('grp-1');
    expect(server.db.getMemoryExtractionCursor('grp-1').lastExtractedSeq).toBe(0);
    expect(server.db.getMemoryExtractionCursor('grp-1::bot-a').lastExtractedSeq).toBe(0);
    expect(server.db.getMemoryExtractionCursor('grp-1::bot-b').lastExtractedSeq).toBe(0);
    expect(server.db.getMemoryExtractionCursor('grp-other::bot-a').lastExtractedSeq).toBe(99);
    void admin;
  });
});
