import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { resolveTurnPrefetchQuery, runBotLoop } from '../src/kernel/bot-loop.js';
import { ContextCacheTracker } from '../src/kernel/engine/context-cache-tracker.js';
import { TurnSteerController } from '../src/kernel/engine/turn-steer.js';
import { snapshotToolCatalog } from '../src/kernel/providers/canonical-json.js';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { ModelRouter } from '../src/kernel/router.js';
import { ToolResultPublisher } from '../src/kernel/tool-results.js';
import { TurnLifecycle } from '../src/kernel/turn-lifecycle.js';
import { createHostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('Issue #786: short-message external memory prefetch fallback and baseline preservation', () => {
  it('resolveTurnPrefetchQuery handles direct queries, short fallbacks, replyTo, extended tails, and empty topics', () => {
    // 1. Direct query >= 3 chars used verbatim
    expect(
      resolveTurnPrefetchQuery({
        tailEntries: [
          { kind: 'message', role: 'user', content: '我下周要去哪里出差？' },
        ],
      }),
    ).toEqual({
      query: '我下周要去哪里出差？',
      skippedTooShort: false,
      usedFallback: false,
    });

    // 2. Short messages fall back to most recent >= 3 char user message in tail
    for (const shortMsg of ['继续', '嗯', 'ok', '?', '']) {
      expect(
        resolveTurnPrefetchQuery({
          tailEntries: [
            { kind: 'message', role: 'user', content: '我下周要去哪里出差？只回答城市。' },
            { kind: 'send-message', message: { content: '杭州' } },
            { kind: 'message', role: 'user', content: shortMsg },
          ],
        }),
      ).toEqual({
        query: '我下周要去哪里出差？只回答城市。',
        skippedTooShort: false,
        usedFallback: true,
      });
    }

    // 3. Short message with replyTo context >= 3 chars uses direct query without fallback
    expect(
      resolveTurnPrefetchQuery({
        tailEntries: [
          { kind: 'message', role: 'user', content: '无关旧问题' },
          { kind: 'message', role: 'user', content: '嗯', replyTo: 'entry-1' },
        ],
        formatReplyTo: () => '[Replying to] 杭州出差行程',
      }),
    ).toEqual({
      query: '嗯\n[Replying to] 杭州出差行程',
      skippedTooShort: false,
      usedFallback: false,
    });

    // 4. Tool-heavy tail with no prior user message falls back via loadExtendedTail
    const loadExtendedTail = vi.fn(() => [
      { kind: 'message', role: 'user', content: '帮我查一下杭州天气和酒店' },
      { kind: 'tool-call', name: 'search' },
    ]);
    expect(
      resolveTurnPrefetchQuery({
        tailEntries: [
          { kind: 'tool-result', name: 'search' },
          { kind: 'message', role: 'user', content: '继续' },
        ],
        loadExtendedTail,
      }),
    ).toEqual({
      query: '帮我查一下杭州天气和酒店',
      skippedTooShort: false,
      usedFallback: true,
    });
    expect(loadExtendedTail).toHaveBeenCalledTimes(1);

    // 5. No prior >= 3 char user message anywhere in current topic skips cleanly
    expect(
      resolveTurnPrefetchQuery({
        tailEntries: [{ kind: 'message', role: 'user', content: '?' }],
        loadExtendedTail: () => [{ kind: 'message', role: 'user', content: 'hi' }],
      }),
    ).toEqual({
      query: '',
      skippedTooShort: true,
      usedFallback: false,
    });
  });

  it('runBotLoop with real ChatHistory falls back on "继续", clears on topic shift, preserves on lone "?", and isolates topic epochs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-issue786-'));
    const server = createHostServer({
      dataDir: dir,
      port: 0,
      forceDemoLlm: true,
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const db = server.db;
    const conv = db.getAgentRecord('main')!;
    const bus = new EventBus();
    const router = new ModelRouter(db, { forceDemo: true });
    const turns = new TurnLifecycle();
    const tools = snapshotToolCatalog([]);
    const candidate = router.resolveCandidates(conv.id)[0]!;
    vi.spyOn(router, 'streamWithFallback').mockImplementation(async function* () {
      yield { candidate, event: { type: 'text', delta: '杭州' } } as const;
      yield { candidate, event: { type: 'done', stopReason: 'stop' } } as const;
    });

    const prefetchQueries: string[] = [];
    const buildHistoryReal = (
      server.kernel as unknown as {
        buildChatHistory: (id: string, ag: typeof conv, opts?: Record<string, unknown>) => ChatMessage[];
      }
    ).buildChatHistory.bind(server.kernel);
    const capturedOpts: Array<Record<string, unknown> | undefined> = [];
    const capturedMessages: ChatMessage[][] = [];
    const buildChatHistory = vi.fn((id: string, ag: typeof conv, opts?: Record<string, unknown>) => {
      capturedOpts.push(opts);
      const msgs = buildHistoryReal(id, ag, opts);
      capturedMessages.push(msgs);
      return msgs;
    });

    let nextPrefetchReturn: string | null = '<external-memory-data provider="Hindsight">\n- 下周去杭州出差\n</external-memory-data>';
    const prefetchForTurn = vi.fn(async (p: { query: string }) => {
      prefetchQueries.push(p.query);
      return nextPrefetchReturn;
    });

    const runTurn = async (userId: string, content: string, reqId: string) => {
      const entry = db.appendTranscriptEntry(conv.id, {
        kind: 'message',
        id: reqId,
        role: 'user',
        content,
        timestampMs: Date.now(),
      });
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
                  memoryEnabled: true,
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
              memoryManager: { prefetchForTurn, syncTurnExternal: async () => {} } as never,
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
            userId,
            reqId,
            turn,
            false,
            undefined,
            { turnStartSeq: entry.seq },
          ),
        () => {},
      );
    };

    const serializeMsgs = (msgs: ChatMessage[]) =>
      msgs.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');

    // Turn 1: establishes external_memory in baseline
    await runTurn(admin.id, '我下周要去哪里出差？只回答城市。', 'req-t1');
    expect(prefetchQueries[0]).toBe('我下周要去哪里出差？只回答城市。');
    expect(serializeMsgs(capturedMessages[0]!)).toContain('下周去杭州出差');

    // Turn 2: short "继续" falls back to Turn 1 query and does NOT remove external_memory
    await runTurn(admin.id, '继续', 'req-t2');
    expect(prefetchQueries[1]).toBe('我下周要去哪里出差？只回答城市。');
    expect(capturedOpts[1]?.externalMemorySection).toContain('下周去杭州出差');
    expect(serializeMsgs(capturedMessages[1]!)).not.toContain('Removed runtime context section(s): external_memory');

    // Turn 3: genuine topic shift (>= 3 chars) returning null clears external_memory (no stale bleed)
    nextPrefetchReturn = null;
    await runTurn(admin.id, '新房子 120 平装修预算多少？', 'req-t3');
    expect(prefetchQueries[2]).toBe('新房子 120 平装修预算多少？');
    expect(capturedOpts[2]?.preserveBaselineExternalMemory).toBeUndefined();
    expect(capturedOpts[2]?.externalMemorySection).toBeNull();

    // Turn 4: seed baseline external_memory again, then archive topic and send lone "?" / "继续"
    nextPrefetchReturn = '<external-memory-data provider="Hindsight">\n- 新话题前记忆\n</external-memory-data>';
    await runTurn(admin.id, '再确认一次我的下周行程', 'req-t4');
    expect(serializeMsgs(capturedMessages[3]!)).toContain('新话题前记忆');

    // Archive topic: epoch 1 has NO >= 3 char user message, so "继续" must NOT cross topic boundary
    db.archiveTranscriptTopic(conv.id);
    const prefetchCountBefore = prefetchQueries.length;
    await runTurn(admin.id, '继续', 'req-t5');
    expect(prefetchQueries.length).toBe(prefetchCountBefore);
    expect(capturedOpts[4]?.preserveBaselineExternalMemory).toBe(true);
    expect(serializeMsgs(capturedMessages[4]!)).not.toContain('Removed runtime context section(s): external_memory');
  });
});
