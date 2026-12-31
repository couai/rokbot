import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { ModelRoutingConfig, TolerantTranscriptEntry } from '@rokbot/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { ChatHistory } from '../src/kernel/chat-history.js';
import {
  AutoCompactionController,
  compactMessagesInPlaceForOverflow,
  resolveOverflowCompactionBoundary,
} from '../src/kernel/compaction.js';
import {
  ContextCacheTracker,
  HybridMemoryEngine,
  IdleCompactionScheduler,
  MemoryExtractionController,
  SubagentRuntime,
  SummarizationOrchestrator,
  ToolExecutionJournal,
  ToolSpillStore,
  TurnSteerController,
  WorkingStateProjector,
  WorkerResourceLock,
  type SummarizableEntry,
} from '../src/kernel/engine/index.js';
import type { ChatMessage, ToolSpec } from '../src/kernel/providers/types.js';
import { ModelRouter } from '../src/kernel/router.js';
import { createIdleCompaction } from '../src/kernel/runtime-services.js';
import { runTurn } from '../src/kernel/turn-execution.js';
import { TurnLifecycle } from '../src/kernel/turn-lifecycle.js';
import { createTurnRetries } from '../src/kernel/turn-retry.js';
import { WorkerCompletion } from '../src/kernel/worker-completion.js';
import { WorkerLoop } from '../src/kernel/worker-loop.js';
import { prepareWorkerContext } from '../src/kernel/worker/context.js';
import type { WorkerSession } from '../src/kernel/worker/lifecycle.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';

function deferred<T = string>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTempDb(agentIds: string[] = ['main']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w42-'));
  const db = new HostDatabase(dir);
  const now = Date.now();
  db.db
    .prepare(
      "INSERT INTO users (id, username, display_name, password_hash, role, created_at_ms, updated_at_ms) VALUES ('u1', 'u1', 'User 1', 'hash', 'admin', ?, ?)",
    )
    .run(now, now);
  for (const id of agentIds) {
    db.db
      .prepare(
        "INSERT INTO agents (id, name, owner_user_id, is_group, created_at_ms, updated_at_ms) VALUES (?, ?, 'u1', 0, ?, ?)",
      )
      .run(id, `Bot ${id}`, now, now);
  }
  return {
    dir,
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function appendMessages(db: HostDatabase, agentId: string, count: number, prefix = 'm') {
  for (let i = 1; i <= count; i++) {
    db.appendTranscriptEntry(agentId, {
      kind: 'message',
      id: `${prefix}-${i}`,
      role: i % 2 === 1 ? 'user' : 'assistant',
      content: `Turn ${i} message payload for ${prefix}`,
      timestampMs: 1_700_000_000_000 + i * 100,
    });
  }
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('Wave 42B: compaction, summarization, handoff parity, worker fence, and memory extractor', () => {
  describe('P0 #3: Idle compaction & compactIfNeededAsync race isolation', () => {
    it('cancels in-flight idle compaction via AbortController when a turn becomes active and skips cooldown', async () => {
      const { db, dir, cleanup } = makeTempDb(['ag-idle']);
      cleanups.push(cleanup);
      appendMessages(db, 'ag-idle', 24);
      const bus = new EventBus(db);
      const summarizer = new SummarizationOrchestrator();
      const compactor = new AutoCompactionController(db, bus, summarizer);

      let busy = false;
      const flushGate = deferred<void>();
      let seenFlushSignal: AbortSignal | undefined;
      const flushBeforeCompaction = vi.fn(async (_id: string, opts?: { signal?: AbortSignal }) => {
        seenFlushSignal = opts?.signal;
        await flushGate.promise;
      });
      const compactSpy = vi.fn(async (p: Parameters<AutoCompactionController['compactIfNeededAsync']>[0]) =>
        compactor.compactIfNeededAsync(p),
      );

      const sched = createIdleCompaction({
        db,
        router: {
          resolveCandidates: () => [
            { contextMode: 'auto', summaryThresholdTokens: 50_000, contextWindowTokens: 128_000 },
          ],
        } as unknown as ModelRouter,
        turns: { busy: () => busy } as unknown as TurnLifecycle,
        toolSpills: new ToolSpillStore(path.join(dir, 'spills')),
        observations: {
          lastMicroCompactionByAgent: new Map(),
          lastObservedContext: new Map(),
        } as never,
        memoryExtractor: { flushBeforeCompaction } as unknown as MemoryExtractionController,
        compactIfNeededAsync: compactSpy,
        invalidateSentPrefixState: () => {},
        compactIdleWorkersForAgent: async () => 0,
      });

      const oldTime = Date.now() - 10 * 60_000;
      sched.markActivity('ag-idle', 80_000, oldTime);

      const tickPromise = sched.tick(Date.now());
      await new Promise((r) => setTimeout(r, 10));
      expect(flushBeforeCompaction).toHaveBeenCalledTimes(1);
      expect(seenFlushSignal?.aborted).toBe(false);

      // Simulate new turn becoming active while flushBeforeCompaction is still running
      busy = true;
      sched.abortAgent('ag-idle');
      expect(seenFlushSignal?.aborted).toBe(true);
      flushGate.resolve();
      await tickPromise;

      // Neither compactIfNeededAsync nor checkpoint persisted, and cooldown was not set
      expect(compactSpy).not.toHaveBeenCalled();
      expect(db.getLatestActiveCompaction('ag-idle')).toBeNull();
      busy = false;
      expect(sched.shouldCompactAgent('ag-idle', { now: Date.now() })).toBe(true);
    });

    it('does not coalesce compactIfNeededAsync across mismatched useLlm or abort signals', async () => {
      const { db, cleanup } = makeTempDb(['ag-coalesce']);
      cleanups.push(cleanup);
      appendMessages(db, 'ag-coalesce', 24);
      const bus = new EventBus(db);
      const summarizer = new SummarizationOrchestrator();
      const controller = new AutoCompactionController(db, bus, summarizer);

      const llmGate = deferred<string>();
      const callModes: Array<{ useLlm: boolean; signalAborted: boolean }> = [];
      const streamSummaryFn = vi.fn(async (p: { signal: AbortSignal }) => {
        callModes.push({ useLlm: true, signalAborted: p.signal.aborted });
        return await new Promise<string>((resolve, reject) => {
          p.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
          void llmGate.promise.then(resolve);
        });
      });

      // Caller 1: useLlm: true with ac1
      const ac1 = new AbortController();
      const p1 = controller.compactIfNeededAsync({
        agentId: 'ag-coalesce',
        ownerUserId: 'u1',
        estimatedTokens: 150_000,
        summaryThresholdTokens: 96_000,
        useLlm: true,
        signal: ac1.signal,
        streamSummaryFn,
      });

      // Caller 2: unlinked caller (no signal, useLlm: false) must NOT fail when ac1 aborts
      const p2 = controller.compactIfNeededAsync({
        agentId: 'ag-coalesce',
        ownerUserId: 'u1',
        estimatedTokens: 150_000,
        summaryThresholdTokens: 96_000,
        useLlm: false,
      });

      await new Promise((r) => setTimeout(r, 10));
      ac1.abort();

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.compacted).toBe(false);
      expect(r2.compacted).toBe(true);
      expect(db.getLatestActiveCompaction('ag-coalesce')).not.toBeNull();

      // Test aborting queued caller 2 without affecting caller 1
      const { db: db2, cleanup: cleanup2 } = makeTempDb(['ag-q']);
      cleanups.push(cleanup2);
      appendMessages(db2, 'ag-q', 24);
      const ctrl2 = new AutoCompactionController(db2, new EventBus(db2), new SummarizationOrchestrator());
      const gate2 = deferred<string>();
      const acA = new AbortController();
      const acB = new AbortController();

      const pA = ctrl2.compactIfNeededAsync({
        agentId: 'ag-q',
        ownerUserId: 'u1',
        estimatedTokens: 150_000,
        summaryThresholdTokens: 96_000,
        useLlm: true,
        signal: acA.signal,
        streamSummaryFn: async () => gate2.promise,
      });
      const pB = ctrl2.compactIfNeededAsync({
        agentId: 'ag-q',
        ownerUserId: 'u1',
        estimatedTokens: 150_000,
        summaryThresholdTokens: 96_000,
        useLlm: true,
        signal: acB.signal,
        streamSummaryFn: async () => 'B should not run',
      });

      acB.abort();
      const resB = await pB;
      expect(resB.compacted).toBe(false);
      expect(acA.signal.aborted).toBe(false);

      gate2.resolve('Caller A succeeded');
      const resA = await pA;
      expect(resA.compacted).toBe(true);
      expect(db2.getLatestActiveCompaction('ag-q')?.summary).toBe('Caller A succeeded');
    });

    it('runTurn aborts idle compaction and settles both flush and compaction cleanly even if compaction rejects', async () => {
      const { db, cleanup } = makeTempDb(['main']);
      cleanups.push(cleanup);
      const bus = new EventBus(db);
      const router = new ModelRouter(db, { forceDemo: true });
      const turns = new TurnLifecycle();
      const idleAbortSpy = vi.fn();
      const flushGate = deferred<void>();
      let flushFinished = false;

      const turnPromise = turns.enqueue(
        'main',
        (turn) =>
          runTurn(
            {
              db,
              bus,
              router,
              turns,
              pendingWorkLedger: {
                shuttingDown: false,
                beginTurn: () => 'pw-1',
                requestIdFor: () => 'req-1',
                endTurn: () => {},
              } as never,
              onboardingInFlight: new Set(),
              groupTurns: {} as never,
              results: { hasActiveEntry: () => true } as never,
              lastObservedContext: new Map([['main', { inputTokens: 150_000 }]]) as never,
              compactor: {
                shouldCompact: () => true,
                compactIfNeededAsync: async () => {
                  throw new Error('compaction failed');
                },
              } as never,
              memoryExtractor: {
                flushBeforeCompaction: async () => {
                  await flushGate.promise;
                  flushFinished = true;
                },
              } as never,
              idleCompaction: { abortAgent: idleAbortSpy } as unknown as IdleCompactionScheduler,
              summaries: { streamSummaryText: async () => '' } as never,
              runBotLoop: async () => ({ input: 150_000, output: 50 }),
              isAgentAlive: () => true,
              isAgentGoneForeignKeyError: () => false,
              syncActiveProgress: () => null,
              emitWebhookEvent: () => {},
              inspectContext: () => ({ usedTokens: 150_000 }),
              isDemoLlmMode: () => true,
              buildWarmCompactionPrefix: () => undefined,
              invalidateSentPrefixState: () => {},
            },
            turn,
            'main',
            'u1',
            'hello',
          ),
        () => {},
      );

      await new Promise((r) => setTimeout(r, 15));
      expect(idleAbortSpy).toHaveBeenCalledWith('main');
      expect(turns.busy('main')).toBe(true);

      flushGate.resolve();
      await turnPromise;
      expect(flushFinished).toBe(true);
    });
  });

  describe('P0 #4: SummarizationOrchestrator cache preservation, signal linking, and reset cleanup', () => {
    it('preserves valid cached background summary on non-matching hash without liveEntries, and evicts on stale liveEntries', async () => {
      const orch = new SummarizationOrchestrator();
      const entries: SummarizableEntry[] = Array.from({ length: 12 }, (_, i) => ({
        id: `e-${i + 1}`,
        seq: i + 1,
        kind: 'message',
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Msg ${i + 1}`,
        timestampMs: 1_700_000_000_000 + i * 100,
      }));

      expect(
        orch.maybeStartBackgroundSummarization({
          agentId: 'ag-cache',
          entries,
          estimatedTokens: 90_000,
          summaryThresholdTokens: 100_000,
          streamSummaryFn: async () => 'Cached parent summary',
        }),
      ).toBe(true);
      await new Promise((r) => setTimeout(r, 10));
      expect(orch.hasCachedBackgroundSummary('ag-cache')).toBe(true);

      // Overflow compaction / unrelated probe calling summarizeNow(skipBackgroundCache: true) or
      // takeValidBackgroundSummary without liveEntries must NOT destroy the cached parent summary.
      const ovfRes = await orch.summarizeNow({
        agentId: 'ag-cache',
        entries: [{ id: 'ovf-0', kind: 'message', role: 'user', content: 'Worker overflow' }],
        useLlm: false,
        skipBackgroundCache: true,
      });
      expect(ovfRes.source).toBe('fallback');
      expect(orch.hasCachedBackgroundSummary('ag-cache')).toBe(true);

      expect(orch.takeValidBackgroundSummary('ag-cache', 'unrelated-hash')).toBeNull();
      expect(orch.hasCachedBackgroundSummary('ag-cache')).toBe(true);

      // Matching hash consumes and returns it.
      const hit = orch.takeValidBackgroundSummary('ag-cache', orch.computePrefixHash(entries));
      expect(hit?.summary).toBe('Cached parent summary');
      expect(orch.hasCachedBackgroundSummary('ag-cache')).toBe(false);

      // Re-cache and verify stale liveEntries evicts it.
      orch.maybeStartBackgroundSummarization({
        agentId: 'ag-cache',
        entries,
        estimatedTokens: 90_000,
        summaryThresholdTokens: 100_000,
        streamSummaryFn: async () => 'Will become stale',
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(orch.hasCachedBackgroundSummary('ag-cache')).toBe(true);

      const mutatedLive = [...entries.slice(0, 3), { ...entries[3]!, id: 'e-4-edited' }, ...entries.slice(4)];
      expect(
        orch.takeValidBackgroundSummary('ag-cache', 'new-hash', {
          liveEntries: mutatedLive,
          maxSplitIndex: mutatedLive.length,
        }),
      ).toBeNull();
      expect(orch.hasCachedBackgroundSummary('ag-cache')).toBe(false);
    });

    it('links maybeStartBackgroundSummarization to turn signal and aborts summarizer + workers on kernel.resetAgentRuntime', async () => {
      const orch = new SummarizationOrchestrator();
      const ac = new AbortController();
      let seenSignal: AbortSignal | undefined;
      const entries: SummarizableEntry[] = Array.from({ length: 10 }, (_, i) => ({
        id: `s-${i}`,
        kind: 'message',
        role: 'user',
        content: `Turn ${i}`,
        timestampMs: 1_700_000_000_000 + i,
      }));
      const gate = deferred<string>();
      expect(
        orch.maybeStartBackgroundSummarization({
          agentId: 'ag-sig',
          entries,
          estimatedTokens: 90_000,
          summaryThresholdTokens: 100_000,
          signal: ac.signal,
          streamSummaryFn: async (p) => {
            seenSignal = p.signal;
            return gate.promise;
          },
        }),
      ).toBe(true);
      expect(seenSignal?.aborted).toBe(false);
      ac.abort();
      expect(seenSignal?.aborted).toBe(true);
      expect(orch.hasInFlightBackgroundSummarization('ag-sig')).toBe(false);
      gate.resolve('Late output');
      await new Promise((r) => setTimeout(r, 10));
      expect(orch.hasCachedBackgroundSummary('ag-sig')).toBe(false);

      // Host server resetAgentRuntime aborts summarizer and active running workers
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w42-reset-'));
      const server: HostServer = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
      cleanups.push(async () => {
        await server.stop();
        fs.rmSync(dir, { recursive: true, force: true });
      });
      server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
      await server.start(false);

      const abortSumSpy = vi.spyOn(server.kernel.summarizer, 'abortForAgent');
      const abortWorkersSpy = vi.spyOn(server.kernel.subagents, 'abortAllForConversation');
      const workerGate = deferred<{ ok: boolean; result: string }>();
      const { record: subRec, promise: subPromise } = server.kernel.subagents.registerAndRun(
        {
          parentAgentId: 'main',
          conversationAgentId: 'main',
          prompt: 'long task',
          subagentType: 'generalPurpose',
          background: true,
        },
        async (ctx) => {
          await new Promise<void>((resolve) => {
            ctx.signal.addEventListener('abort', () => resolve(), { once: true });
            void workerGate.promise.then(() => resolve());
          });
          return { ok: false, result: 'aborted', aborted: ctx.signal.aborted };
        },
      );
      expect(server.kernel.subagents.getSubagent(subRec.id)?.status).toBe('running');

      server.kernel.resetAgentRuntime('main', { deleted: false });
      expect(abortSumSpy).toHaveBeenCalledWith('main');
      expect(abortWorkersSpy).toHaveBeenCalledWith('main', 'Agent runtime reset');
      await subPromise;
      expect(server.kernel.subagents.getSubagent(subRec.id)?.status).toBe('aborted');
    });
  });

  describe('P1 #7: Overflow compaction boundary, warmPrefix, and handoff parity', () => {
    it('derives compactedThroughSeq from actual entry boundaries across attachments and in-memory nudges', async () => {
      const { db, cleanup } = makeTempDb(['main']);
      cleanups.push(cleanup);

      // 1. First turn: user + assistant
      const u1 = db.appendTranscriptEntry('main', {
        kind: 'message',
        id: 'u1',
        role: 'user',
        content: 'First question',
        timestampMs: 1_000,
      });
      const a1 = db.appendTranscriptEntry('main', {
        kind: 'message',
        id: 'a1',
        role: 'assistant',
        content: 'First answer',
        timestampMs: 1_100,
      });

      // 2. Second turn: 3 user-attachment rows + 1 user message (collapsed into ONE ChatMessage!)
      const att1 = db.appendTranscriptEntry('main', {
        kind: 'user-attachment',
        id: 'att-1',
        fileName: 'spec-a.txt',
        batchId: 'b-att',
        timestampMs: 1_200,
      } as unknown as TolerantTranscriptEntry);
      db.appendTranscriptEntry('main', {
        kind: 'user-attachment',
        id: 'att-2',
        fileName: 'spec-b.txt',
        batchId: 'b-att',
        timestampMs: 1_201,
      } as unknown as TolerantTranscriptEntry);
      db.appendTranscriptEntry('main', {
        kind: 'user-attachment',
        id: 'att-3',
        fileName: 'spec-c.txt',
        batchId: 'b-att',
        timestampMs: 1_202,
      } as unknown as TolerantTranscriptEntry);
      const u2 = db.appendTranscriptEntry('main', {
        kind: 'message',
        id: 'u2',
        role: 'user',
        content: 'Review these three specs',
        batchId: 'b-att',
        timestampMs: 1_203,
      } as unknown as TolerantTranscriptEntry);

      // 3. Tool call + tool result
      const tc1 = db.appendTranscriptEntry('main', {
        kind: 'tool-call',
        id: 'tc-row-1',
        toolCallId: 'call_1',
        name: 'ReadFile',
        input: { path: 'spec-a.txt' },
        timestampMs: 1_300,
      } as unknown as TolerantTranscriptEntry);
      const tr1 = db.appendTranscriptEntry('main', {
        kind: 'tool-result',
        id: 'tr-row-1',
        toolCallId: 'call_1',
        name: 'ReadFile',
        output: 'ok',
        timestampMs: 1_400,
      } as unknown as TolerantTranscriptEntry);

      // 4. Queued user message admitted concurrently after messages snapshot
      const uQueued = db.appendTranscriptEntry('main', {
        kind: 'message',
        id: 'u-queued',
        role: 'user',
        content: 'New concurrent message',
        timestampMs: 1_500,
      });

      const activeEntries = db.getActiveTranscriptAfterSeq('main', 0, 100);
      const summarizedMessages: ChatMessage[] = [
        { role: 'user', content: 'First question' },
        { role: 'assistant', content: 'First answer' },
      ];
      // Retained tail has 3 ChatMessages (att batch+u2, toolCalls, tool) + 1 in-memory nudge (NOT in DB!)
      const retainedTail: ChatMessage[] = [
        {
          role: 'user',
          content: 'Review these three specs\n[Attached file: spec-a.txt]\n[Attached file: spec-b.txt]\n[Attached file: spec-c.txt]',
        },
        { role: 'assistant', content: '', toolCalls: [{ id: 'call_1', name: 'ReadFile', arguments: {} }] },
        { role: 'tool', toolCallId: 'call_1', name: 'ReadFile', content: 'ok' },
        { role: 'user', content: 'Please continue without calling tools.' },
      ];

      const boundary = resolveOverflowCompactionBoundary(activeEntries, {
        previousBoundary: 0,
        summarizedMessages,
        retainedTail,
      });
      // Must stop right before att1 (so compactedThroughSeq === a1.seq, keeping all 3 attachments + u2 + tc1 + tr1 + uQueued active!)
      expect(boundary.compactedThroughSeq).toBe(a1.seq);
      expect(Number(att1.seq)).toBeGreaterThan(boundary.compactedThroughSeq);
      expect(Number(u2.seq)).toBeGreaterThan(boundary.compactedThroughSeq);
      expect(Number(tc1.seq)).toBeGreaterThan(boundary.compactedThroughSeq);
      expect(Number(tr1.seq)).toBeGreaterThan(boundary.compactedThroughSeq);
      expect(Number(uQueued.seq)).toBeGreaterThan(boundary.compactedThroughSeq);
      expect(Number(u1.seq)).toBeLessThanOrEqual(boundary.compactedThroughSeq);

      // Single-message truncation (no retainedTail) must NOT advance compactedThroughSeq
      const truncBoundary = resolveOverflowCompactionBoundary(activeEntries, {
        previousBoundary: 0,
        summarizedMessages: [],
        retainedTail: undefined,
      });
      expect(truncBoundary.compactedThroughSeq).toBe(0);
    });

    it('buildWarmCompactionPrefix preserves signed thinkingBlocks and trims non-archived keepRecentEntries', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w42-warm-'));
      const server: HostServer = createHostServer({
        dataDir: dir,
        port: 0,
        forceDemoLlm: false,
        fetchImpl: async () => new Response('offline', { status: 500 }),
      });
      cleanups.push(async () => {
        await server.stop();
        fs.rmSync(dir, { recursive: true, force: true });
      });
      const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
      server.router.updateConfig({
        version: 1,
        providers: [
          { id: 'p-ant', name: 'Anthropic', apiFormat: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'sk-ant' },
        ],
        profiles: [{ id: 'prof-ant', name: 'Claude', providerId: 'p-ant', model: 'claude-sonnet-4-6' }],
        defaultRoute: { profileId: 'prof-ant', effort: 'default', fallbacks: [] },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: {},
      });

      // Seed 24 entries (12 turns): first 8 will be archived, last 16 kept in keepRecentEntries=16
      for (let i = 1; i <= 24; i++) {
        server.db.appendTranscriptEntry('main', {
          kind: 'message',
          id: `wm-${i}`,
          role: i % 2 === 1 ? 'user' : 'assistant',
          content: `Warm message #${i}`,
          timestampMs: 1_700_000_000_000 + i * 100,
        });
      }

      const kernel = server.kernel as unknown as {
        history: ChatHistory;
        setSentPrefixState: (k: string, s: unknown) => void;
      };
      const built = kernel.history.buildChatHistory('main', server.db.getAgentRecord('main')!, {
        role: 'parent',
        userId: admin.id,
        includeUserTimestamps: true,
        pinSystemBaseline: true,
      });
      // Inject signed thinkingBlocks on an early archived assistant message and unsigned reasoning on another
      const tagged = built.map((m) => {
        if (m.role === 'assistant' && m.content.includes('Warm message #2')) {
          return {
            ...m,
            reasoning: 'ephemeral unsigned thought',
            reasoningOrigin: { apiFormat: 'anthropic' as const, providerId: 'p-ant', model: 'claude-sonnet-4-6' },
            thinkingBlocks: [
              { thinking: 'unsigned block' },
              { thinking: 'signed block', signature: 'sig-abc-123' },
            ],
          };
        }
        return m;
      });
      kernel.setSentPrefixState('main:main:chat', {
        sourceHashes: tagged.map((_, i) => `h-${i}`),
        messages: tagged,
        rebuiltTokens: 1_000,
        appends: 0,
      });

      const warm = kernel.history.buildWarmCompactionPrefix('main');
      expect(warm).toBeDefined();
      const joined = warm!.messages.map((m) => m.content).join('\n');
      // Archived entry #8 is included; non-archived keepRecentEntries (#9..#24) are excluded!
      expect(joined).toContain('Warm message #8');
      expect(joined).not.toContain('Warm message #9');
      expect(joined).not.toContain('Warm message #24');

      // Signed thinkingBlock is preserved, while ephemeral unsigned reasoning & unsigned block are stripped
      const msg2 = warm!.messages.find((m) => m.role === 'assistant' && m.content.includes('Warm message #2')) as Extract<
        ChatMessage,
        { role: 'assistant' }
      >;
      expect(msg2).toBeDefined();
      expect(msg2.reasoning).toBeUndefined();
      expect(msg2.reasoningOrigin).toBeUndefined();
      expect(msg2.thinkingBlocks).toEqual([{ thinking: 'signed block', signature: 'sig-abc-123' }]);
    });

    it('propagates compactionSeq, prunedTools, and fallback routeSnapshot reordering on handoff', async () => {
      const { db, dir, cleanup } = makeTempDb(['main']);
      cleanups.push(cleanup);
      const bus = new EventBus(db);

      const seenModels: string[] = [];
      const mockSrv = http.createServer(async (req, res) => {
        if (req.url === '/v1/chat/completions' && req.method === 'POST') {
          const chunks: Buffer[] = [];
          for await (const ch of req) chunks.push(ch as Buffer);
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model: string };
          seenModels.push(body.model);
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Handoff ok' }, finish_reason: 'stop' }] })}\n\n`);
          res.write('data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(404).end();
      });
      await new Promise<void>((r) => mockSrv.listen(0, '127.0.0.1', () => r()));
      cleanups.push(() => new Promise<void>((r) => mockSrv.close(() => r())));
      const addr = mockSrv.address() as { port: number };
      const mockUrl = `http://127.0.0.1:${addr.port}/v1`;

      const modelCfg: ModelRoutingConfig = {
        version: 1,
        providers: [{ id: 'p1', name: 'P1', apiFormat: 'openai', baseUrl: mockUrl, apiKey: 'sk' }],
        profiles: [
          { id: 'prof-primary', name: 'Primary', providerId: 'p1', model: 'primary-model' },
          { id: 'prof-fallback', name: 'Fallback', providerId: 'p1', model: 'fallback-model' },
        ],
        defaultRoute: {
          profileId: 'prof-primary',
          effort: 'default',
          fallbacks: [{ profileId: 'prof-fallback' }],
        },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: {},
      };
      db.saveModelConfig(modelCfg);
      const router = new ModelRouter(db, { forceDemo: false });
      const conv = db.getAgentRecord('main')!;
      const prunedToolMsg = { role: 'tool' as const, toolCallId: 'tc-old', name: 'ReadFile', content: '[pruned]' };
      const handoffMsgs: ChatMessage[] = [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'task' },
      ];
      const handoffTools: ToolSpec[] = [];
      const handoffSentState = {
        sourceHashes: ['s0', 's1'],
        messages: handoffMsgs,
        rebuiltTokens: 100,
        appends: 2,
        compactionSeq: 42,
        prunedTools: new Map([['s-tool', prunedToolMsg]]),
        baseToolCount: 3,
        providerId: 'p1',
        model: 'fallback-model',
      };

      const fakeSession = {
        deps: {
          tools: { getToolsForAgent: () => [] },
          resolvePromptBoxEnv: () => ({ boxMode: 'host', boxWorkspaceRoot: dir }),
          history: { getDeferredPartitionOptions: () => ({}) },
          observations: { lastForkParityByAgent: new Map() },
        },
        params: {
          parentAgentId: 'main',
          conversationAgentId: 'main',
          userId: 'u1',
          prompt: 'continue',
          subagentType: 'generalPurpose',
          background: true,
          handoff: {
            messages: handoffMsgs,
            sentState: handoffSentState,
            tools: handoffTools,
            routeSnapshot: router.snapshotRoute('main'),
            providerId: 'p1',
            profileId: 'prof-fallback',
            model: 'fallback-model',
            maxRemainingSteps: 4,
          },
        },
        conv,
        speaker: conv,
        prepareWorkspace: async () => {},
        activeWorktree: null,
      } as unknown as WorkerSession;

      const ctxRes = await prepareWorkerContext(
        fakeSession,
        { subagentId: 'sub-1' } as never,
        undefined,
        'GENERAL',
        false,
      );
      expect(ctxRes.initialForkSentState?.compactionSeq).toBe(42);
      expect(ctxRes.initialForkSentState?.prunedTools?.get('s-tool')).toEqual(prunedToolMsg);
      expect(ctxRes.initialForkSentState?.baseToolCount).toBe(3);

      // Now verify WorkerLoop reorders routeSnapshot so fallback-model is tried first!
      const subagents = new SubagentRuntime({ onSettled: () => {} });
      const loop = new WorkerLoop({
        db,
        router,
        connectors: undefined,
        observations: {
          lastForkParityByAgent: new Map(),
          lastObservedWorkerContext: new Map(),
        } as never,
        workerActivity: { subagentLiveActivity: new Map(), backgroundWakeSkip: new Set() } as never,
        voiceActivity: {} as never,
        prompts: {} as never,
        tools: { getToolsForAgent: () => [], getHooks: () => ({}) } as never,
        pendingWorkLedger: { armSubagent: () => {}, disarmSubagent: () => {}, shuttingDown: false } as never,
        toolJournal: new ToolExecutionJournal(db),
        subagents,
        summarizer: new SummarizationOrchestrator(),
        contextCacheTracker: new ContextCacheTracker(),
        toolSpills: new ToolSpillStore(path.join(dir, 'spills')),
        workingState: new WorkingStateProjector(db),
        autoReviewCache: new Map(),
        isDemoLlmMode: () => false,
        getSentPrefixState: () => null,
        resolvePromptBoxEnv: () => ({ boxMode: 'host', boxWorkspaceRoot: dir }) as never,
        syncActiveProgress: () => {},
        planRequestContext: async (_id, msgs, _prev, _max, _sig, _scope, _ret, compactionSeq) => ({
          messages: msgs,
          nextSentState: {
            sourceHashes: ['s0', 's1'],
            messages: msgs,
            rebuiltTokens: 100,
            appends: 3,
            compactionSeq,
          },
          rebuildReason: 'none',
          estimatedTokens: 100,
          selectMessagesForProvider: () => msgs,
        }),
        results: {} as never,
        turnAttachments: {} as never,
        history: { getDeferredPartitionOptions: () => ({}) } as never,
        summaries: {} as never,
        approvals: {} as never,
      });

      const handle = loop.executeSubagentLoop(fakeSession.params);
      const outcome = await handle.promise;
      expect(outcome.ok).toBe(true);
      expect(seenModels).toEqual(['fallback-model']);
      void bus;
    });
  });

  describe('P1 #9: WorkerCompletion coalesced user fence', () => {
    it('selects maximum targetUserSeq and matching targetUserEntryId across coalesced requireParentReport items', async () => {
      const { db, cleanup } = makeTempDb(['conv-fence']);
      cleanups.push(cleanup);
      const bus = new EventBus(db);
      const runHiddenTurn = vi.fn(async () => {});
      let runningIds = ['w-newer'];

      const completion = new WorkerCompletion(
        {
          db,
          bus,
          observations: {
            lastObservedContext: new Map(),
            lastObservedWorkerContext: new Map(),
          } as never,
          workerActivity: {
            workerChangedFiles: new Map(),
            lastStickyWorkerByConv: new Map(),
            backgroundWakeSkip: new Set(),
            subagentLiveActivity: new Map(),
          } as never,
          voiceActivity: {
            lastStickyVoiceWorkerByConv: new Map(),
            recentVoiceWorkerOutcomesByAgent: new Map(),
          } as never,
          workerResourceLock: new WorkerResourceLock(),
          idleCompaction: new IdleCompactionScheduler({
            isRunning: () => false,
            getContextWindowTokens: () => null,
            compactAgent: async () => false,
          }),
          subagents: {
            listRunningSubagents: () =>
              runningIds.map((id) => ({
                id,
                conversationAgentId: 'conv-fence',
                background: true,
              })),
          } as never,
          pendingWorkLedger: { shuttingDown: false, disarmSubagent: () => {} } as never,
          toolSpills: new ToolSpillStore(fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w42-spill-'))),
          syncActiveProgress: () => {},
          runHiddenTurn,
        },
        { coalesceMs: 50 },
      );

      // Older worker finishes first (targetUserSeq: 10), while newer worker (targetUserSeq: 25) is still running
      completion.settle(
        {
          id: 'w-older',
          parentAgentId: 'conv-fence',
          conversationAgentId: 'conv-fence',
          userId: 'u1',
          prompt: 'Older task',
          subagentType: 'generalPurpose',
          background: true,
          status: 'done',
          startedAtMs: Date.now() - 2000,
          stepsCompleted: 1,
          requireParentReport: true,
          targetUserEntryId: 'entry-10',
          targetUserSeq: 10,
          targetUserPrompt: 'Older question',
        },
        { status: 'done', result: 'Older result', stepsCompleted: 1 },
      );
      expect(runHiddenTurn).not.toHaveBeenCalled();

      // Newer worker finishes second (targetUserSeq: 25)
      runningIds = [];
      completion.settle(
        {
          id: 'w-newer',
          parentAgentId: 'conv-fence',
          conversationAgentId: 'conv-fence',
          userId: 'u1',
          prompt: 'Newer task',
          subagentType: 'generalPurpose',
          background: true,
          status: 'done',
          startedAtMs: Date.now() - 1000,
          stepsCompleted: 1,
          requireParentReport: true,
          targetUserEntryId: 'entry-25',
          targetUserSeq: 25,
          targetUserPrompt: 'Newer question',
        },
        { status: 'done', result: 'Newer result', stepsCompleted: 1 },
      );

      expect(runHiddenTurn).toHaveBeenCalledTimes(1);
      const opts = runHiddenTurn.mock.calls[0]![3] as {
        targetUserSeq?: number;
        targetUserEntryId?: string;
        requireVisibleReply?: boolean;
      };
      expect(opts.requireVisibleReply).toBe(true);
      expect(opts.targetUserSeq).toBe(25);
      expect(opts.targetUserEntryId).toBe('entry-25');
      expect(String(runHiddenTurn.mock.calls[0]![2])).toContain('entry-25');
    });
  });

  describe('P1 #10: MemoryExtractionController reliability', () => {
    it('flushBeforeCompaction awaits in-flight auto_extract then extracts newly added entries', async () => {
      const { db, dir, cleanup } = makeTempDb(['ag-mem']);
      cleanups.push(cleanup);
      db.saveMemoryConfig({ enabled: true, preCompactionFlush: true });
      const bus = new EventBus(db);
      const engine = new HybridMemoryEngine(db);

      const m1 = db.appendTranscriptEntry('ag-mem', {
        kind: 'message',
        id: 'mem-1',
        role: 'user',
        content: 'My favorite editor is Neovim.',
        timestampMs: 1_000,
      });

      const autoGate = deferred<string | null>();
      let callCount = 0;
      const extractor = new MemoryExtractionController({
        db,
        bus,
        memoryEngine: engine,
        isDemoLlmMode: () => false,
        getVaultPlaintexts: () => [],
        streamMemoryLlmFn: async ({ userPrompt }) => {
          callCount++;
          if (callCount === 1) return autoGate.promise;
          if (userPrompt.includes('TypeScript')) {
            return JSON.stringify({
              operations: [
                { op: 'ADD', scope: 'agent', category: 'project', content: 'Project uses strict TypeScript' },
              ],
            });
          }
          return JSON.stringify({ operations: [] });
        },
      });

      const autoPromise = extractor.extractIncrementalForAgent('ag-mem', { source: 'auto_extract' });
      await new Promise((r) => setTimeout(r, 10));

      // Append a newer entry while auto_extract is in flight
      const m2 = db.appendTranscriptEntry('ag-mem', {
        kind: 'message',
        id: 'mem-2',
        role: 'user',
        content: 'Our project uses strict TypeScript everywhere.',
        timestampMs: 1_100,
      });

      const flushPromise = extractor.flushBeforeCompaction('ag-mem');
      await new Promise((r) => setTimeout(r, 10));

      // Release auto_extract (extracted m1)
      autoGate.resolve(
        JSON.stringify({
          operations: [{ op: 'ADD', scope: 'agent', category: 'fact', content: 'User uses Neovim' }],
        }),
      );

      await Promise.all([autoPromise, flushPromise]);

      expect(callCount).toBe(2);
      expect(db.getMemoryExtractionCursor('ag-mem').lastExtractedSeq).toBe(m2.seq);
      expect(Number(m2.seq)).toBeGreaterThan(Number(m1.seq));
      const items = db.listMemoryItems({ owners: [{ scope: 'agent', ownerId: 'ag-mem' }], status: 'active' });
      expect(items.some((i) => i.content.includes('Neovim'))).toBe(true);
      expect(items.some((i) => i.content.includes('TypeScript'))).toBe(true);
      void dir;
    });

    it('never advances cursor/turnsSinceExtract or records lastError when aborted', async () => {
      const { db, cleanup } = makeTempDb(['ag-abort-mem']);
      cleanups.push(cleanup);
      db.saveMemoryConfig({ enabled: true, preCompactionFlush: true, minNewTurns: 1, idleSeconds: 60 });
      const bus = new EventBus(db);
      const engine = new HybridMemoryEngine(db);

      db.appendTranscriptEntry('ag-abort-mem', {
        kind: 'message',
        id: 'ma-1',
        role: 'user',
        content: 'Please remember I prefer concise answers.',
        timestampMs: 1_000,
      });

      const llmGate = deferred<string | null>();
      const extractor = new MemoryExtractionController({
        db,
        bus,
        memoryEngine: engine,
        isDemoLlmMode: () => false,
        getVaultPlaintexts: () => [],
        streamMemoryLlmFn: async ({ signal }) => {
          return await new Promise<string | null>((resolve) => {
            signal.addEventListener('abort', () => resolve(null), { once: true });
            void llmGate.promise.then(resolve);
          });
        },
      });

      extractor.noteTurnCompleted({ agentId: 'ag-abort-mem', userId: 'u1', userText: 'hello' });
      const ac = new AbortController();
      const extractPromise = extractor.extractIncrementalForAgent('ag-abort-mem', {
        force: true,
        signal: ac.signal,
      });
      await new Promise((r) => setTimeout(r, 10));
      ac.abort();
      const res = await extractPromise;

      expect(res.ok).toBe(false);
      expect(res.skippedReason).toBe('aborted');
      const cursor = db.getMemoryExtractionCursor('ag-abort-mem');
      expect(cursor.lastExtractedSeq).toBe(0);
      expect(cursor.lastError).toBeNull();
      expect((extractor as unknown as { turnsSinceExtract: Map<string, number> }).turnsSinceExtract.get('ag-abort-mem')).toBe(1);
    });

    it('mutually excludes extract and dream, guards deleted agent after LLM await, and aborts active controllers in stop()', async () => {
      const { db, cleanup } = makeTempDb(['ag-mut', 'ag-del']);
      cleanups.push(cleanup);
      db.saveMemoryConfig({ enabled: true, autoDreamEnabled: true });
      const bus = new EventBus(db);
      const engine = new HybridMemoryEngine(db);

      engine.upsertItem({ scope: 'agent', ownerId: 'ag-mut', category: 'fact', content: 'Fact A', source: 'auto_extract' });
      engine.upsertItem({ scope: 'agent', ownerId: 'ag-mut', category: 'fact', content: 'Fact B', source: 'auto_extract' });
      db.appendTranscriptEntry('ag-mut', {
        kind: 'message',
        id: 'mut-1',
        role: 'user',
        content: 'New durable fact C to extract',
        timestampMs: 1_000,
      });
      db.appendTranscriptEntry('ag-del', {
        kind: 'message',
        id: 'del-1',
        role: 'user',
        content: 'Durable fact before deletion',
        timestampMs: 1_000,
      });

      const dreamGate = deferred<string | null>();
      const delGate = deferred<string | null>();
      const stopSignalSeen: AbortSignal[] = [];

      const extractor = new MemoryExtractionController({
        db,
        bus,
        memoryEngine: engine,
        isDemoLlmMode: () => false,
        getVaultPlaintexts: () => [],
        streamMemoryLlmFn: async ({ agentId, signal }) => {
          stopSignalSeen.push(signal);
          if (agentId === 'ag-mut') return dreamGate.promise;
          return delGate.promise;
        },
      });

      // Start dream on ag-mut; concurrent extractIncrementalForAgent must report in_flight
      const dreamPromise = extractor.runDreamConsolidation({ agentId: 'ag-mut', force: true });
      await new Promise((r) => setTimeout(r, 10));
      const concurrentExtract = await extractor.extractIncrementalForAgent('ag-mut', { force: true });
      expect(concurrentExtract.skippedReason).toBe('in_flight');
      dreamGate.resolve(JSON.stringify({ operations: [] }));
      await dreamPromise;

      // Delete ag-del while LLM is in flight; controller must skip persistence without throwing
      const delExtract = extractor.extractIncrementalForAgent('ag-del', { force: true });
      await new Promise((r) => setTimeout(r, 10));
      db.deleteAgents(['ag-del']);
      delGate.resolve(
        JSON.stringify({ operations: [{ op: 'ADD', scope: 'agent', category: 'fact', content: 'Should not persist' }] }),
      );
      const delRes = await delExtract;
      expect(delRes.ok).toBe(false);
      expect(delRes.skippedReason).toBe('agent_not_found');

      // stop() aborts active LLM controllers
      const stopGate = deferred<string | null>();
      const extractor2 = new MemoryExtractionController({
        db,
        bus,
        memoryEngine: engine,
        isDemoLlmMode: () => false,
        getVaultPlaintexts: () => [],
        streamMemoryLlmFn: async ({ signal }) => {
          stopSignalSeen.push(signal);
          return new Promise<string | null>((resolve) => {
            signal.addEventListener('abort', () => resolve(null), { once: true });
            void stopGate.promise.then(resolve);
          });
        },
      });
      const pStop = extractor2.extractIncrementalForAgent('ag-mut', { force: true });
      await new Promise((r) => setTimeout(r, 10));
      const lastSig = stopSignalSeen.at(-1)!;
      expect(lastSig.aborted).toBe(false);
      extractor2.stop();
      expect(lastSig.aborted).toBe(true);
      await pStop;
    });
  });
});
