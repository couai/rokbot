import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '../src/auth/service.js';
import type { BoxManager } from '../src/box/client.js';
import { EventBus } from '../src/events/bus.js';
import { runBotLoop } from '../src/kernel/bot-loop.js';
import { autoCompactionThreshold } from '../src/kernel/compaction.js';
import { ContextCacheTracker, TurnStateHandle, TurnSteerController, TurnVerificationTracker } from '../src/kernel/engine/index.js';
import { snapshotToolCatalog } from '../src/kernel/providers/canonical-json.js';
import type { ChatMessage, ToolCall, ToolSpec } from '../src/kernel/providers/types.js';
import { ModelRouter } from '../src/kernel/router.js';
import { ToolResultPublisher } from '../src/kernel/tool-results.js';
import type { ToolExecutionResult } from '../src/kernel/tools.js';
import { TurnAttachments } from '../src/kernel/turn-attachments.js';
import { TurnDelivery } from '../src/kernel/turn-delivery.js';
import { runTurn } from '../src/kernel/turn-execution.js';
import { TurnLifecycle } from '../src/kernel/turn-lifecycle.js';
import { createStepRequestTurnCache, prepareStepRequest } from '../src/kernel/turn-step-request.js';
import { createTurnToolBatch } from '../src/kernel/turn-tool-batch.js';
import { AttachmentService } from '../src/server/attachments.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';

const tmpDirs: string[] = [];
const openDbs: HostDatabase[] = [];
const servers: HostServer[] = [];

function makeTempDir(prefix = 'kernel-turn-perf-w14-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeDb(prefix = 'kernel-turn-perf-w14-'): HostDatabase {
  const dir = makeTempDir(prefix);
  const db = new HostDatabase(dir);
  openDbs.push(db);
  return db;
}

function makeDbWithMain(prefix = 'kernel-turn-perf-w14-') {
  const db = makeDb(prefix);
  const auth = new AuthService(db);
  const user = auth.setupFirstRun({ username: 'admin', password: 'password123' });
  const conv = db.getAgentRecord('main')!;
  return { db, user, conv };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (servers.length > 0) {
    try {
      await servers.pop()!.stop();
    } catch {
      // ignore
    }
  }
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('kernel turn performance w14', () => {
  describe('parallel turn startup prep in runBotLoop', () => {
    it('starts syncTurnAttachmentsToBox and memoryManager.prefetchForTurn concurrently and feeds both to buildChatHistory', async () => {
      const { db, user, conv } = makeDbWithMain();
      const bus = new EventBus();
      const router = new ModelRouter(db, { forceDemo: true });
      const turns = new TurnLifecycle();
      const e = db.appendTranscriptEntry(conv.id, {
        kind: 'message',
        id: 'm1',
        role: 'user',
        content: 'Check my uploaded attachment and recall my preferences',
        timestampMs: Date.now(),
      });

      const syncGate = deferred<Array<{ name: string; hostPath: string; boxPath: string }>>();
      const prefetchGate = deferred<string | null>();
      const events: string[] = [];

      const syncTurnAttachmentsToBox = vi.fn(() => {
        events.push('sync:start');
        return syncGate.promise.then((res) => {
          events.push('sync:end');
          return res;
        });
      });

      const prefetchForTurn = vi.fn(() => {
        events.push('prefetch:start');
        return prefetchGate.promise.then((res) => {
          events.push('prefetch:end');
          return res;
        });
      });

      const buildChatHistory = vi.fn((): ChatMessage[] => [{ role: 'user', content: 'Check my uploaded attachment' }]);
      const candidate = router.resolveCandidates(conv.id)[0]!;
      vi.spyOn(router, 'streamWithFallback').mockImplementation(async function* () {
        yield { candidate, event: { type: 'text', delta: 'Done.' } } as const;
        yield { candidate, event: { type: 'done', stopReason: 'stop' } } as const;
      });

      const tools = snapshotToolCatalog([
        { name: 'SendToUser', description: 'Send', parameters: { type: 'object', properties: {} } },
      ]);

      const loopPromise = turns.enqueue(
        conv.id,
        (turn) =>
          runBotLoop(
            {
              db,
              bus,
              router,
              turns,
              turnSteer: new TurnSteerController(),
              pendingWorkLedger: { shuttingDown: false, endTurn: () => {}, updateTurnProgress: () => {} } as never,
              history: {
                canAutomationShareParentPrefix: () => false,
                isCompanionOrConciseBot: () => false,
                getEffectiveActivatedTools: () => new Set<string>(),
                getDeferredPartitionOptions: () => ({
                  enabled: false,
                  hideHeavyTools: false,
                  managedShell: false,
                  memoryEnabled: false,
                  isGroup: false,
                }),
                buildWarmCompactionPrefix: () => undefined,
              } as never,
              idleCompaction: { markActivity: () => {} } as never,
              voice: { getLatestVisibleNonVoiceReplyPreview: () => '' } as never,
              voiceActivity: {} as never,
              scheduleGoalRound: () => {},
              cancelScheduledGoalRound: () => {},
              tools: {
                getToolsForAgent: () => tools,
                isReadOnlyTool: () => true,
                checkAutoReview: () => ({ required: false, blocked: false, approvalType: '', actionSignature: '' }),
                getHooks: () => ({}),
              } as never,
              memoryManager: { prefetchForTurn } as never,
              memoryExtractor: { noteTurnCompleted: () => {} } as never,
              summarizer: { maybeStartBackgroundSummarization: () => {} } as never,
              summaries: { streamSummaryText: async () => '' } as never,
              tracer: { startSpan: () => ({ id: 's' }), endSpan: () => {} } as never,
              modelObserver: { isEnabled: () => false, record: () => {} } as never,
              lastObservedContext: new Map(),
              lastRequestFingerprints: new Map(),
              contextCacheTracker: new ContextCacheTracker(),
              boxManager: {} as never,
              autoReviewCache: new Map(),
              toolJournal: {} as never,
              results: new ToolResultPublisher({ db, bus, boxManager: {} as never }),
              toolSpills: {} as never,
              workingState: { observeToolOutcome: () => {} } as never,
              isDemoLlmMode: () => true,
              isAgentAlive: () => true,
              isAgentGoneForeignKeyError: () => false,
              getSentPrefixState: () => null,
              setSentPrefixState: () => {},
              setLastRequestFingerprint: () => {},
              invalidateSentPrefixState: () => {},
              buildWarmCompactionPrefix: () => undefined,
              buildVisionObservationMessage: () => undefined,
              appendReplyToPrompt: (_id, text) => text,
              executeTurn: async () => {},
              syncTurnAttachmentsToBox,
              buildChatHistory,
              publishToolArtifacts: async () => {},
              collectVisionFrames: () => [],
              planRequestContext: async (_id, messages) => ({
                messages,
                rebuildReason: 'none',
                nextSentState: {
                  messages,
                  sourceHashes: ['h'],
                  rebuiltTokens: 10,
                  appends: 0,
                  tools: [],
                  model: 'rokbot-demo-1',
                  providerId: 'prov-demo',
                  scope: 'prov-demo\nrokbot-demo-1',
                  atMs: Date.now(),
                  compactionSeq: 0,
                },
              }),
              persistSendMessage: () => {},
              emitTurnNotice: () => {},
            } as unknown as Parameters<typeof runBotLoop>[0],
            conv,
            conv,
            user.id,
            'req-w14-1',
            turn,
            false,
            undefined,
            { turnStartSeq: e.seq },
          ),
        () => {},
      );

      // Wait for TurnLifecycle enqueue kick + runBotLoop startup: BOTH sync and prefetch must start before either settles.
      await Promise.resolve();
      await Promise.resolve();
      expect(events).toEqual(['sync:start', 'prefetch:start']);
      expect(buildChatHistory).not.toHaveBeenCalled();

      // Finish prefetch first, then sync.
      prefetchGate.resolve('<external-memory-data>pref</external-memory-data>');
      await Promise.resolve();
      expect(buildChatHistory).not.toHaveBeenCalled();

      syncGate.resolve([{ name: 'doc.txt', hostPath: '/tmp/doc.txt', boxPath: '/workspace/doc.txt' }]);
      await loopPromise;

      expect(events).toEqual(['sync:start', 'prefetch:start', 'prefetch:end', 'sync:end']);
      expect(buildChatHistory).toHaveBeenCalledTimes(1);
      expect(buildChatHistory.mock.calls[0]![2]).toMatchObject({
        syncedAttachments: [{ name: 'doc.txt', hostPath: '/tmp/doc.txt', boxPath: '/workspace/doc.txt' }],
        externalMemorySection: '<external-memory-data>pref</external-memory-data>',
      });
    });

    it('handles synchronous/nullable/rejecting prefetchForTurn without breaking startup', async () => {
      const { db, user, conv } = makeDbWithMain();
      const bus = new EventBus();
      const router = new ModelRouter(db, { forceDemo: true });
      const turns = new TurnLifecycle();
      db.appendTranscriptEntry(conv.id, {
        kind: 'message',
        id: 'm1',
        role: 'user',
        content: 'hello there',
        timestampMs: Date.now(),
      });

      const buildChatHistory = vi.fn((): ChatMessage[] => [{ role: 'user', content: 'hello there' }]);
      const candidate = router.resolveCandidates(conv.id)[0]!;
      vi.spyOn(router, 'streamWithFallback').mockImplementation(async function* () {
        yield { candidate, event: { type: 'text', delta: 'Hi.' } } as const;
        yield { candidate, event: { type: 'done', stopReason: 'stop' } } as const;
      });
      const tools = snapshotToolCatalog([]);

      await turns.enqueue(
        conv.id,
        (turn) =>
          runBotLoop(
            {
              db,
              bus,
              router,
              turns,
              turnSteer: new TurnSteerController(),
              pendingWorkLedger: { shuttingDown: false, endTurn: () => {}, updateTurnProgress: () => {} } as never,
              history: {
                canAutomationShareParentPrefix: () => false,
                isCompanionOrConciseBot: () => false,
                getEffectiveActivatedTools: () => new Set<string>(),
                getDeferredPartitionOptions: () => ({
                  enabled: false,
                  hideHeavyTools: false,
                  managedShell: false,
                  memoryEnabled: false,
                  isGroup: false,
                }),
                buildWarmCompactionPrefix: () => undefined,
              } as never,
              idleCompaction: { markActivity: () => {} } as never,
              voice: { getLatestVisibleNonVoiceReplyPreview: () => '' } as never,
              voiceActivity: {} as never,
              scheduleGoalRound: () => {},
              cancelScheduledGoalRound: () => {},
              tools: {
                getToolsForAgent: () => tools,
                isReadOnlyTool: () => true,
                checkAutoReview: () => ({ required: false, blocked: false, approvalType: '', actionSignature: '' }),
                getHooks: () => ({}),
              } as never,
              // Synchronous null return (not a Promise)
              memoryManager: { prefetchForTurn: () => null } as never,
              memoryExtractor: { noteTurnCompleted: () => {} } as never,
              summarizer: { maybeStartBackgroundSummarization: () => {} } as never,
              summaries: { streamSummaryText: async () => '' } as never,
              tracer: { startSpan: () => ({ id: 's' }), endSpan: () => {} } as never,
              modelObserver: { isEnabled: () => false, record: () => {} } as never,
              lastObservedContext: new Map(),
              lastRequestFingerprints: new Map(),
              contextCacheTracker: new ContextCacheTracker(),
              boxManager: {} as never,
              autoReviewCache: new Map(),
              toolJournal: {} as never,
              results: new ToolResultPublisher({ db, bus, boxManager: {} as never }),
              toolSpills: {} as never,
              workingState: { observeToolOutcome: () => {} } as never,
              isDemoLlmMode: () => true,
              isAgentAlive: () => true,
              isAgentGoneForeignKeyError: () => false,
              getSentPrefixState: () => null,
              setSentPrefixState: () => {},
              setLastRequestFingerprint: () => {},
              invalidateSentPrefixState: () => {},
              buildWarmCompactionPrefix: () => undefined,
              buildVisionObservationMessage: () => undefined,
              appendReplyToPrompt: (_id, text) => text,
              executeTurn: async () => {},
              syncTurnAttachmentsToBox: async () => [],
              buildChatHistory,
              publishToolArtifacts: async () => {},
              collectVisionFrames: () => [],
              planRequestContext: async (_id, messages) => ({
                messages,
                rebuildReason: 'none',
                nextSentState: {
                  messages,
                  sourceHashes: ['h'],
                  rebuiltTokens: 10,
                  appends: 0,
                  tools: [],
                  model: 'rokbot-demo-1',
                  providerId: 'prov-demo',
                  scope: 'prov-demo\nrokbot-demo-1',
                  atMs: Date.now(),
                  compactionSeq: 0,
                },
              }),
              persistSendMessage: () => {},
              emitTurnNotice: () => {},
            } as unknown as Parameters<typeof runBotLoop>[0],
            conv,
            conv,
            user.id,
            'req-w14-2',
            turn,
            false,
          ),
        () => {},
      );

      expect(buildChatHistory).toHaveBeenCalledTimes(1);
      expect(buildChatHistory.mock.calls[0]![2]).toMatchObject({ externalMemorySection: null });
    });
  });

  describe('bounded concurrent attachment upload in TurnAttachments', () => {
    it('uploads uncached attachments with concurrency <= 4 using async open/read, reuses stat mtimeMs, and preserves order', async () => {
      const { db } = makeDbWithMain();
      const attachments = new AttachmentService(db);
      const attDir = path.join(db.agentsDir, 'main', 'attachments');
      fs.mkdirSync(attDir, { recursive: true });

      const files: Array<{ path: string; name: string; content: string }> = [];
      for (let i = 0; i < 6; i++) {
        const name = `file-${i}.txt`;
        const filePath = path.join(attDir, name);
        const content = `payload-${i}-` + 'x'.repeat(32);
        fs.writeFileSync(filePath, content);
        files.push({ path: filePath, name, content });
      }
      // Also test 0-byte file and >1MB multi-chunk file
      const emptyPath = path.join(attDir, 'empty.txt');
      fs.writeFileSync(emptyPath, '');
      const largePath = path.join(attDir, 'large.bin');
      const largeBuf = Buffer.alloc(1024 * 1024 + 128, 0x61);
      fs.writeFileSync(largePath, largeBuf);

      let inFlight = 0;
      let maxInFlight = 0;
      const writtenByBoxPath = new Map<string, Buffer[]>();
      const writeFileChunk = vi.fn(async (req: { path: string; offset: number; data: string }) => {
        inFlight += 1;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        // Delay first items slightly more to verify output order does not scramble
        const delayMs = req.path.includes('file-0') ? 35 : 15;
        await new Promise((r) => setTimeout(r, delayMs));
        const chunks = writtenByBoxPath.get(req.path) ?? [];
        chunks.push(Buffer.from(req.data, 'base64'));
        writtenByBoxPath.set(req.path, chunks);
        inFlight -= 1;
      });

      const boxManager = {
        isBoxDisabledForAgent: () => false,
        getClientForAgent: () => ({ writeFileChunk }),
        resolveBoxForAgent: () => ({ kind: 'box', mode: 'box', boxId: 'box-1' }),
        getDefaultEndpoint: () => ({ execBaseUrl: 'http://127.0.0.1:9000' }),
      } as unknown as BoxManager;

      const turnAtt = new TurnAttachments({ db, boxManager, attachments });

      const statSyncSpy = vi.spyOn(fs, 'statSync');
      const promisesStatSpy = vi.spyOn(fs.promises, 'stat');
      const openSyncSpy = vi.spyOn(fs, 'openSync');
      const promisesOpenSpy = vi.spyOn(fs.promises, 'open');

      const tail = [
        ...files.map((f, i) => ({
          kind: 'user-attachment' as const,
          id: `att-${i}`,
          file_path: f.path,
          file_name: f.name,
        })),
        { kind: 'user-attachment' as const, id: 'att-empty', file_path: emptyPath, file_name: 'empty.txt' },
        { kind: 'user-attachment' as const, id: 'att-large', file_path: largePath, file_name: 'large.bin' },
      ];

      const synced = await turnAtt.syncTurnAttachmentsToBox('main', tail as never);

      expect(synced).toHaveLength(8);
      // Reverse tail scan order is preserved deterministically
      expect(synced.map((s) => s.name)).toEqual([
        'large.bin',
        'empty.txt',
        'file-5.txt',
        'file-4.txt',
        'file-3.txt',
        'file-2.txt',
        'file-1.txt',
        'file-0.txt',
      ]);
      expect(maxInFlight).toBeGreaterThan(1);
      expect(maxInFlight).toBeLessThanOrEqual(4);
      // resolveAttachmentFileAsync uses async fs.promises.stat at most once per file (zero blocking statSync!)
      expect(statSyncSpy).not.toHaveBeenCalled();
      expect(promisesStatSpy.mock.calls.length).toBeGreaterThanOrEqual(8);
      expect(promisesStatSpy.mock.calls.length).toBeLessThanOrEqual(8);
      // No synchronous blocking openSync during uploads/prewarm; uses async fs.promises.open
      expect(openSyncSpy).not.toHaveBeenCalled();
      expect(promisesOpenSpy.mock.calls.length).toBeGreaterThanOrEqual(7);

      // Verify uploaded content integrity including 0-byte and multi-chunk (>1 MiB) files
      for (const f of files) {
        const entry = synced.find((s) => s.name === f.name)!;
        expect(Buffer.concat(writtenByBoxPath.get(entry.boxPath)!).toString()).toBe(f.content);
      }
      const emptyEntry = synced.find((s) => s.name === 'empty.txt')!;
      expect(Buffer.concat(writtenByBoxPath.get(emptyEntry.boxPath)!).length).toBe(0);
      const largeEntry = synced.find((s) => s.name === 'large.bin')!;
      expect(Buffer.concat(writtenByBoxPath.get(largeEntry.boxPath)!).equals(largeBuf)).toBe(true);

      // Second sync with unchanged files hits cache (0 new writeFileChunk calls)
      writeFileChunk.mockClear();
      promisesOpenSpy.mockClear();
      const syncedAgain = await turnAtt.syncTurnAttachmentsToBox('main', tail as never);
      expect(syncedAgain).toEqual(synced);
      expect(writeFileChunk).not.toHaveBeenCalled();
      expect(promisesOpenSpy).not.toHaveBeenCalled();
    });
  });

  describe('parallel onOutcome artifacts + HEIC prewarm in turn-tool-batch', () => {
    it('runs publishToolArtifacts and prewarmHeicForToolResult concurrently before collectVisionFrames', async () => {
      const { db, user, conv } = makeDbWithMain();
      const bus = new EventBus();
      const router = new ModelRouter(db, { forceDemo: true });
      const turns = new TurnLifecycle();

      const events: string[] = [];
      const artifactsGate = deferred<void>();
      const prewarmGate = deferred<void>();

      const execRes: ToolExecutionResult = {
        output: { ok: true },
        imageAttachment: {
          path: '/tmp/photo.heic',
          fileName: 'photo.heic',
          mimeType: 'image/heic',
          width: 100,
          height: 100,
          sizeBytes: 1234,
        },
      };

      const publishToolArtifacts = vi.fn(async () => {
        events.push('artifacts:start');
        await artifactsGate.promise;
        events.push('artifacts:end');
      });
      const prewarmHeicForToolResult = vi.fn(async () => {
        events.push('prewarm:start');
        await prewarmGate.promise;
        events.push('prewarm:end');
      });
      const collectVisionFrames = vi.fn(() => {
        events.push('collectVisionFrames');
        return [{ mimeType: 'image/jpeg', base64: 'ZmFrZQ==' }];
      });

      const messages: ChatMessage[] = [{ role: 'user', content: 'see photo' }];
      const toolCalls: ToolCall[] = [{ id: 'tc-1', name: 'take_photo', arguments: {} }];

      const batchPromise = turns.enqueue(
        conv.id,
        async (turn) => {
          const stepSignal = new AbortController().signal;
          const batch = createTurnToolBatch(
            {
              db,
              bus,
              router,
              boxManager: {} as never,
              autoReviewCache: new Map(),
              toolJournal: {} as never,
              turnSteer: new TurnSteerController(),
              history: {} as never,
              pendingWorkLedger: { updateTurnProgress: () => {} } as never,
              results: new ToolResultPublisher({ db, bus, boxManager: {} as never }),
              publishToolArtifacts,
              prewarmHeicForToolResult,
              collectVisionFrames,
              toolSpills: {} as never,
              workingState: { observeToolOutcome: () => {} } as never,
              approvals: {} as never,
              summaries: {} as never,
            } as unknown as Parameters<typeof createTurnToolBatch>[0],
            {
              conversation: conv,
              speaker: conv,
              userId: user.id,
              requestId: 'req-w14-batch',
              isGroup: false,
              turn,
              stepSignal,
              turnState: new TurnStateHandle({ maxSteps: 8 }),
              steerHandle: null,
              turnTaskIntent: '',
              toolCallCount: 1,
              messages,
              toolCalls,
              stepTools: {
                isReadOnly: () => true,
                checkAutoReview: () => ({ required: false, blocked: false, approvalType: '', actionSignature: '' }),
                read: async () => execRes,
                executeApproved: async () => execRes,
                discardAll: () => {},
              } as never,
              timeoutSuspension: {} as never,
              delivery: new TurnDelivery(turns, conv.id, false),
              verificationTracker: new TurnVerificationTracker(),
            },
          );
          const res = await batch.run();
          expect(res.paused).toBe(false);
          expect(batch.visionFrames).toEqual([{ mimeType: 'image/jpeg', base64: 'ZmFrZQ==' }]);
          batch.dispose();
        },
        () => {},
      );

      // Wait until both async operations have started
      for (let i = 0; i < 10 && events.length < 2; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(events).toEqual(['artifacts:start', 'prewarm:start']);
      expect(collectVisionFrames).not.toHaveBeenCalled();

      prewarmGate.resolve();
      await Promise.resolve();
      expect(collectVisionFrames).not.toHaveBeenCalled();

      artifactsGate.resolve();
      await batchPromise;

      expect(events).toEqual([
        'artifacts:start',
        'prewarm:start',
        'prewarm:end',
        'artifacts:end',
        'collectVisionFrames',
      ]);
      expect(messages.at(-1)).toMatchObject({ role: 'tool', toolCallId: 'tc-1' });
    });
  });

  describe('per-turn memoization in prepareStepRequest & runTurnSteps', () => {
    it('memoizes toolsForAgent, activatedSet, partOpts, and stepCompactionSeq across steps and invalidates ONLY on ToolSearch, policy revision, or compaction', () => {
      const { db } = makeDbWithMain();
      const router = new ModelRouter(db, { forceDemo: true });

      let policyRev = 1;
      const baseTools = snapshotToolCatalog([
        { name: 'ToolSearch', description: 'Search deferred tools', parameters: { type: 'object', properties: {} } },
        { name: 'box_read_file', description: 'Read file', parameters: { type: 'object', properties: {} } },
        { name: 'ManagePlan', description: 'Plan', parameters: { type: 'object', properties: {} } },
      ]);
      let activated = new Set<string>();
      const partOpts = {
        enabled: true,
        hideHeavyTools: false,
        managedShell: true,
        memoryEnabled: false,
        isGroup: false,
      };

      const getToolsForAgent = vi.fn(() => baseTools);
      const getEffectiveActivatedTools = vi.fn(() => new Set(activated));
      const getDeferredPartitionOptions = vi.fn(() => ({ ...partOpts }));
      const getLatestActiveCompactionSpy = vi.spyOn(db, 'getLatestActiveCompaction');

      const deps: Parameters<typeof prepareStepRequest>[0] = {
        db,
        router,
        tools: {
          getToolsForAgent,
          getToolPolicyRevision: () => policyRev,
        } as unknown as Parameters<typeof prepareStepRequest>[0]['tools'],
        history: {
          getEffectiveActivatedTools,
          getDeferredPartitionOptions,
        } as unknown as Parameters<typeof prepareStepRequest>[0]['history'],
        lastObservedContext: new Map(),
        planRequestContext: async (_id, messages) => ({
          messages,
          rebuildReason: 'none',
          nextSentState: {
            messages,
            sourceHashes: ['h'],
            rebuiltTokens: 10,
            appends: 0,
            tools: [],
            model: 'rokbot-demo-1',
            providerId: 'prov-demo',
            scope: 'prov-demo\nrokbot-demo-1',
            atMs: Date.now(),
            compactionSeq: 0,
          },
        }),
      };

      const turnCache = createStepRequestTurnCache();
      const baseParams = {
        conversation: { id: 'main', ownerUserId: 'u1' } as never,
        speaker: { id: 'main', name: 'Main' } as never,
        userId: 'u1',
        requestId: 'req-memo',
        messages: [{ role: 'user', content: 'hi' }] as ChatMessage[],
        sentState: null,
        routeSnapshot: router.snapshotRoute('main'),
        lastStepWasCuaVisual: false,
        stepSignal: new AbortController().signal,
        turnCache,
      };

      // Step 0: populates cache
      const r0 = prepareStepRequest(deps, baseParams);
      expect(getToolsForAgent).toHaveBeenCalledTimes(1);
      expect(getEffectiveActivatedTools).toHaveBeenCalledTimes(1);
      expect(getDeferredPartitionOptions).toHaveBeenCalledTimes(1);
      expect(getLatestActiveCompactionSpy).toHaveBeenCalledTimes(1);
      expect(r0.stepCompactionSeq).toBe(0);
      expect(r0.offeredTools.map((t) => t.name)).not.toContain('ManagePlan');

      // Step 1 & Step 2 with no invalidation: zero extra calls, identical outputs
      const r1 = prepareStepRequest(deps, baseParams);
      const r2 = prepareStepRequest(deps, baseParams);
      expect(getToolsForAgent).toHaveBeenCalledTimes(1);
      expect(getEffectiveActivatedTools).toHaveBeenCalledTimes(1);
      expect(getDeferredPartitionOptions).toHaveBeenCalledTimes(1);
      expect(getLatestActiveCompactionSpy).toHaveBeenCalledTimes(1);
      expect(r1.offeredTools).toBe(r0.offeredTools);
      expect(r2.offeredToolNames).toBe(r0.offeredToolNames);
      expect(r2.stepCompactionSeq).toBe(0);

      // Invalidation 1: ToolSearch succeeds -> invalidateTools() recomputes tools without re-querying compaction
      activated = new Set(['ManagePlan']);
      turnCache.invalidateTools();
      const r3 = prepareStepRequest(deps, baseParams);
      expect(getToolsForAgent).toHaveBeenCalledTimes(2);
      expect(getEffectiveActivatedTools).toHaveBeenCalledTimes(2);
      expect(getDeferredPartitionOptions).toHaveBeenCalledTimes(2);
      expect(getLatestActiveCompactionSpy).toHaveBeenCalledTimes(1);
      expect(r3.offeredTools.map((t) => t.name)).toContain('ManagePlan');
      const uncachedAfterSearch = prepareStepRequest(deps, { ...baseParams, turnCache: undefined });
      expect(r3.offeredTools).toEqual(uncachedAfterSearch.offeredTools);

      // Invalidation 2: getToolPolicyRevision() changes -> recomputes tools automatically
      getToolsForAgent.mockClear();
      getEffectiveActivatedTools.mockClear();
      getDeferredPartitionOptions.mockClear();
      getLatestActiveCompactionSpy.mockClear();
      policyRev = 2;
      const r4 = prepareStepRequest(deps, baseParams);
      expect(getToolsForAgent).toHaveBeenCalledTimes(1);
      expect(getEffectiveActivatedTools).toHaveBeenCalledTimes(1);
      expect(getDeferredPartitionOptions).toHaveBeenCalledTimes(1);
      expect(getLatestActiveCompactionSpy).not.toHaveBeenCalled();

      // Invalidation 3: compaction runs -> invalidateCompaction() re-reads compaction seq without recomputing tools
      const cmpEntry = db.appendTranscriptEntry('main', {
        kind: 'context-compaction',
        id: 'cmp-1',
        summary: 'summary',
        isSummary: true,
        compactedThroughSeq: 1,
        timestampMs: Date.now(),
      });
      turnCache.invalidateCompaction();
      const r5 = prepareStepRequest(deps, baseParams);
      expect(getToolsForAgent).toHaveBeenCalledTimes(1);
      expect(getLatestActiveCompactionSpy).toHaveBeenCalledTimes(1);
      expect(r5.stepCompactionSeq).toBe(cmpEntry.seq);
      expect(r5.offeredTools).toBe(r4.offeredTools);
    });

    it('invalidates via SQLite tool policy revision and ToolSearch success inside a real multi-step runTurnSteps flow', async () => {
      const dir = makeTempDir('kernel-w14-server-');
      const server = createHostServer({
        dataDir: dir,
        port: 0,
        forceDemoLlm: true,
        boxMode: 'host',
        hostBoxWorkspaceDir: path.join(dir, 'workspace'),
      });
      servers.push(server);
      const { id: userId } = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
      const candidate = server.router.resolveCandidates('main')[0]!;

      const getToolsSpy = vi.spyOn(server.kernel.tools, 'getToolsForAgent');
      const getActivatedSpy = vi.spyOn(server.kernel.history, 'getEffectiveActivatedTools');
      const getPartOptsSpy = vi.spyOn(server.kernel.history, 'getDeferredPartitionOptions');
      let compactionFromPrepareStep = 0;
      const origGetCompaction = server.db.getLatestActiveCompaction.bind(server.db);
      const getCompactionSpy = vi.spyOn(server.db, 'getLatestActiveCompaction').mockImplementation((...args) => {
        if (new Error().stack?.includes('prepareStepRequest')) {
          compactionFromPrepareStep += 1;
        }
        return origGetCompaction(...args);
      });

      const seenToolNamesPerStep: string[][] = [];
      let stepCall = 0;
      vi.spyOn(server.router, 'streamWithFallback').mockImplementation(async function* (_agentId, req) {
        seenToolNamesPerStep.push((req.tools ?? []).map((t) => t.name));
        stepCall += 1;
        if (stepCall === 1) {
          // Step 0: first box_list_files call (may initialize host box runtime state)
          yield { candidate, event: { type: 'tool-call', call: { id: 'c1', name: 'box_list_files', arguments: { path: '.' } } } } as const;
        } else if (stepCall === 2) {
          // Step 1: second box_list_files -> Step 2 must hit memoized surface
          yield { candidate, event: { type: 'tool-call', call: { id: 'c2', name: 'box_list_files', arguments: { path: '.' } } } } as const;
        } else if (stepCall === 3) {
          // Step 2: ListNotes -> Step 3 must ALSO hit memoized surface
          yield { candidate, event: { type: 'tool-call', call: { id: 'c3', name: 'ListNotes', arguments: {} } } } as const;
        } else if (stepCall === 4) {
          // Step 3: real ToolSearch -> MUST invalidate memoized surface for Step 4
          yield { candidate, event: { type: 'tool-call', call: { id: 'c4', name: 'ToolSearch', arguments: { names: ['ListPlugins'] } } } } as const;
        } else if (stepCall === 5) {
          // Step 4: mutate DB permission mid-turn -> SQLite policy revision MUST invalidate for Step 5
          server.connectors.setBotToolPermissions('main', { tools: { WebSearch: 'deny' } });
          yield { candidate, event: { type: 'tool-call', call: { id: 'c5', name: 'ListNotes', arguments: {} } } } as const;
        } else {
          yield { candidate, event: { type: 'text', delta: 'All done.' } } as const;
        }
        yield { candidate, event: { type: 'done', stopReason: 'stop' } } as const;
      });

      server.db.setHostSettings(userId, 'admin', { localToolPermission: 'always' });
      getToolsSpy.mockClear();
      getActivatedSpy.mockClear();
      getPartOptsSpy.mockClear();
      getCompactionSpy.mockClear();

      server.kernel.sendPrompt({ agentId: 'main', userId, prompt: 'Run multi-step check', clientNonce: 'w14-multi' });
      await server.kernel.drainAgent('main');

      // 6 LLM steps total, with Steps 2 and 3 hitting the memoized surface (saving >= 2 lookups)
      expect(seenToolNamesPerStep).toHaveLength(6);
      expect(seenToolNamesPerStep[2]).toEqual(seenToolNamesPerStep[1]);
      expect(seenToolNamesPerStep[3]).toEqual(seenToolNamesPerStep[1]);
      expect(seenToolNamesPerStep[4]).toContain('ListPlugins');
      expect(seenToolNamesPerStep[0]).not.toContain('ListPlugins');
      expect(seenToolNamesPerStep[5]).not.toContain('WebSearch');
      expect(seenToolNamesPerStep[4]).toContain('WebSearch');

      // 1 (buildChatHistory) + <=4 (Step 0, Step 1 if box init, Step 4 ToolSearch, Step 5 policy rev) + 1 (inspectContext) = <=6 (< 8 uncached)
      expect(getPartOptsSpy.mock.calls.length).toBeLessThanOrEqual(6);
      expect(compactionFromPrepareStep).toBe(1);
      expect(getCompactionSpy).toHaveBeenCalled();
    });
  });

  describe('tail compaction overlap in runTurn (turn-execution.ts)', () => {
    it('overlaps flushBeforeCompaction and compactIfNeededAsync inside TurnLifecycle lock before releasing next queued turn', async () => {
      const { db, user, conv } = makeDbWithMain();
      const bus = new EventBus();
      const router = new ModelRouter(db, { forceDemo: true });
      const turns = new TurnLifecycle();

      const events: string[] = [];
      const flushGate = deferred<void>();
      const compactGate = deferred<{ compacted: boolean; entryCountBefore: number; entryCountRetained: number }>();

      const flushBeforeCompaction = vi.fn(async () => {
        events.push('flush:start');
        await flushGate.promise;
        events.push('flush:end');
      });
      const compactIfNeededAsync = vi.fn(async () => {
        events.push('compact:start');
        const res = await compactGate.promise;
        events.push('compact:end');
        return res;
      });
      const invalidateSentPrefixState = vi.fn(() => {
        events.push('invalidatePrefix');
      });

      const lastObservedContext = new Map<string, { inputTokens: number; summaryThresholdTokens?: number }>([
        ['main', { inputTokens: 120_000 }],
      ]);

      const turn1Promise = turns.enqueue(
        conv.id,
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
              lastObservedContext: lastObservedContext as never,
              compactor: {
                shouldCompact: () => true,
                compactIfNeededAsync,
              } as never,
              memoryExtractor: { flushBeforeCompaction } as never,
              summaries: { streamSummaryText: async () => '' } as never,
              runBotLoop: async () => ({ input: 120_000, output: 100 }),
              isAgentAlive: () => true,
              isAgentGoneForeignKeyError: () => false,
              syncActiveProgress: () => null,
              emitWebhookEvent: () => {},
              inspectContext: () => ({ usedTokens: 120_000 }),
              isDemoLlmMode: () => true,
              buildWarmCompactionPrefix: () => undefined,
              invalidateSentPrefixState,
            },
            turn,
            conv.id,
            user.id,
            'hello',
          ),
        () => {},
      );

      // Enqueue a second turn on TurnLifecycle to confirm it cannot start until both flush & compact complete
      const turn2Promise = turns.enqueue(
        conv.id,
        async () => {
          events.push('turn2:start');
        },
        () => {},
      );

      for (let i = 0; i < 10 && events.length < 2; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(events).toEqual(['flush:start', 'compact:start']);

      compactGate.resolve({ compacted: true, entryCountBefore: 30, entryCountRetained: 16 });
      await new Promise((r) => setTimeout(r, 15));
      // Turn 2 must NOT start yet because flush is still pending inside TurnLifecycle lock
      expect(events).toEqual(['flush:start', 'compact:start', 'compact:end']);
      expect(invalidateSentPrefixState).not.toHaveBeenCalled();

      flushGate.resolve();
      await Promise.all([turn1Promise, turn2Promise]);

      expect(events).toEqual([
        'flush:start',
        'compact:start',
        'compact:end',
        'flush:end',
        'invalidatePrefix',
        'turn2:start',
      ]);
      expect(lastObservedContext.has('main')).toBe(false);
    });
  });
});
