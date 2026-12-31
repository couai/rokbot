import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ContextCacheTracker,
  MAX_OBSERVED_RETENTION_MS,
  messageDigest,
} from '../src/kernel/engine/context-cache-tracker.js';
import { ToolSpillStore } from '../src/kernel/engine/tool-spill.js';
import { planRequestContext } from '../src/kernel/prefix-cache.js';
import { resolvePromptCacheRetentionMs } from '../src/kernel/prompt-retention.js';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { snapshotToolCatalog } from '../src/kernel/providers/canonical-json.js';
import { ModelRouter } from '../src/kernel/router.js';
import { createStepUsage } from '../src/kernel/turn-usage.js';
import { HostDatabase } from '../src/storage/db.js';

const tmpDirs: string[] = [];
const openDbs: HostDatabase[] = [];

function makeTempDir(prefix = 'kv-w22-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeDb(): HostDatabase {
  const db = new HostDatabase(makeTempDir('kv-w22-db-'));
  openDbs.push(db);
  return db;
}

afterEach(() => {
  vi.restoreAllMocks();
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

describe('Wave 22D adaptive observed provider cache retention', () => {
  it('keeps ContextCacheTracker.predict strictly honoring explicit retentionMs', () => {
    let now = 1_000_000;
    const tracker = new ContextCacheTracker({ now: () => now });
    const scope = 'prov-1\ndeepseek-chat';
    const turn1: ChatMessage[] = [
      { role: 'system', content: 'System prompt' },
      { role: 'user', content: 'Check watcher status' },
      { role: 'assistant', content: 'All good' },
    ];
    const turn2: ChatMessage[] = [
      ...turn1,
      { role: 'user', content: 'Check again 15m later' },
      { role: 'assistant', content: 'Still good' },
    ];

    tracker.record({ scope, prefixMessages: turn1, at: now }, 0, 20_000);
    now += 15 * 60_000;
    tracker.record({ scope, prefixMessages: turn2, at: now }, 19_500, 20_000);

    // Learned retention expanded past 15m:
    expect(tracker.resolveEffectiveRetentionMs(scope, 5 * 60_000)).toBe(16 * 60_000);

    // Direct predict() with an explicit 5m retentionMs MUST still strictly honor 5m:
    now += 10 * 60_000;
    expect(tracker.predict({ scope, prefixMessages: turn2, retentionMs: 5 * 60_000 })).toBe(
      'likely-cold',
    );
    expect(
      tracker.predict({
        scope,
        prefixMessages: turn2,
        retentionMs: tracker.resolveEffectiveRetentionMs(scope, 5 * 60_000),
      }),
    ).toBe('likely-warm');
  });

  it('learns, caps, ignores insignificant hits, and resets on explicit cold miss cleanly', () => {
    let now = 10_000;
    const tracker = new ContextCacheTracker({ now: () => now });
    const scope = 'openai-1\ngpt-5';
    const p1: ChatMessage[] = [
      { role: 'system', content: 'Sys' },
      { role: 'user', content: 'T1' },
    ];
    const p2: ChatMessage[] = [...p1, { role: 'assistant', content: 'A1' }];
    const p3: ChatMessage[] = [...p2, { role: 'user', content: 'T2' }];
    const p4: ChatMessage[] = [...p3, { role: 'assistant', content: 'A2' }];
    const p5: ChatMessage[] = [...p4, { role: 'user', content: 'T3' }];
    const p6: ChatMessage[] = [...p5, { role: 'assistant', content: 'A3' }];

    // Initial record
    tracker.record({ scope, prefixMessages: p1, at: now }, 0, 10_000);
    expect(tracker.resolveEffectiveRetentionMs(scope, 5 * 60_000)).toBe(5 * 60_000);
    expect(tracker.resolveEffectiveRetentionMs(scope, 0)).toBe(0);

    // Insignificant hit (< 4096 cacheRead or < 0.5 ratio) must NOT extend TTL
    now += 15 * 60_000;
    tracker.record({ scope, prefixMessages: p2, at: now }, 3_000, 5_000);
    expect(tracker.resolveEffectiveRetentionMs(scope, 5 * 60_000)).toBe(5 * 60_000);

    now += 15 * 60_000;
    tracker.record({ scope, prefixMessages: p3, at: now }, 5_000, 20_000); // 25% < 50%
    expect(tracker.resolveEffectiveRetentionMs(scope, 5 * 60_000)).toBe(5 * 60_000);

    // Significant hit after 15m gap -> learns 16m
    now += 15 * 60_000;
    tracker.record(
      { scope, prefixDigests: p4.map(messageDigest), at: now },
      18_000,
      20_000,
    );
    expect(tracker.resolveEffectiveRetentionMs(scope, 5 * 60_000)).toBe(16 * 60_000);

    // Cold miss AFTER learned TTL already expired (e.g. 25m > 16m) must NOT clear the valid 16m TTL
    now += 25 * 60_000;
    tracker.record({ scope, prefixMessages: p5, at: now }, 0, 20_000);
    expect(tracker.resolveEffectiveRetentionMs(scope, 5 * 60_000)).toBe(16 * 60_000);

    // Explicit cold miss WITHIN learned TTL (10m < 16m, >= 60s) clears learned TTL
    now += 10 * 60_000;
    tracker.record({ scope, prefixMessages: p6, at: now }, 500, 20_000); // 2.5% < 10%
    expect(tracker.resolveEffectiveRetentionMs(scope, 5 * 60_000)).toBe(5 * 60_000);

    // Re-learn with very long gap -> capped at MAX_OBSERVED_RETENTION_MS (60m)
    now += 90 * 60_000;
    tracker.record({ scope, prefixMessages: [...p6, { role: 'user', content: 'T4' }], at: now }, 20_000, 22_000);
    expect(tracker.resolveEffectiveRetentionMs(scope, 5 * 60_000)).toBe(MAX_OBSERVED_RETENTION_MS);

    // Cold miss with observedCacheReadTokens === 0 within learned 60m clears it
    now += 10 * 60_000;
    tracker.record({ scope, prefixMessages: [...p6, { role: 'user', content: 'T4' }, { role: 'assistant', content: 'A4' }], at: now }, 0, 22_000);
    expect(tracker.resolveEffectiveRetentionMs(scope, 5 * 60_000)).toBe(5 * 60_000);

    // clear() clears observedWarmTtlByScope too
    now += 12 * 60_000;
    const p7: ChatMessage[] = [...p6, { role: 'user', content: 'T4' }, { role: 'assistant', content: 'A4' }, { role: 'user', content: 'T5' }];
    const p8: ChatMessage[] = [...p7, { role: 'assistant', content: 'A5' }];
    tracker.record({ scope, prefixMessages: p7, at: now }, 0, 10_000);
    now += 12 * 60_000;
    tracker.record({ scope, prefixMessages: p8, at: now }, 9_000, 10_000);
    expect(tracker.resolveEffectiveRetentionMs(scope, 5 * 60_000)).toBe(13 * 60_000);
    tracker.clear();
    expect(tracker.resolveEffectiveRetentionMs(scope, 5 * 60_000)).toBe(5 * 60_000);
  });

  it('bounds observedWarmTtlByScope to 128 entries with LRU eviction', () => {
    let now = 1_000;
    const tracker = new ContextCacheTracker({ now: () => now, maxEntries: 512 });
    const baseMsgs: ChatMessage[] = [{ role: 'user', content: 'ping' }];
    const nextMsgs: ChatMessage[] = [
      { role: 'user', content: 'ping' },
      { role: 'assistant', content: 'pong' },
    ];

    for (let i = 0; i < 128; i++) {
      const scope = `prov\nmodel-${i}`;
      tracker.record({ scope, prefixMessages: baseMsgs, at: now }, 0, 10_000);
      tracker.record({ scope, prefixMessages: nextMsgs, at: now + 15 * 60_000 }, 9_500, 10_000);
    }

    // Refresh model-0 recency so model-1 becomes the least recently used entry
    expect(tracker.resolveEffectiveRetentionMs('prov\nmodel-0', 5 * 60_000)).toBe(16 * 60_000);

    // Adding a 129th scope must evict model-1, while preserving model-0 and model-128
    const extraScope = 'prov\nmodel-128';
    tracker.record({ scope: extraScope, prefixMessages: baseMsgs, at: now }, 0, 10_000);
    tracker.record({ scope: extraScope, prefixMessages: nextMsgs, at: now + 15 * 60_000 }, 9_500, 10_000);

    expect(tracker.resolveEffectiveRetentionMs('prov\nmodel-1', 5 * 60_000)).toBe(5 * 60_000);
    expect(tracker.resolveEffectiveRetentionMs('prov\nmodel-0', 5 * 60_000)).toBe(16 * 60_000);
    expect(tracker.resolveEffectiveRetentionMs(extraScope, 5 * 60_000)).toBe(16 * 60_000);
  });

  it('prevents planRequestContext from cold-pruning historical tool outputs on 15m openai watcher intervals once warm retention is observed', async () => {
    let now = 10_000_000;
    const tracker = new ContextCacheTracker({ now: () => now });
    const spills = new ToolSpillStore(makeTempDir('kv-w22-spill-'));
    const scope = 'cosfoc\ndeepseek-chat';
    const baseRetentionMs = resolvePromptCacheRetentionMs('openai', 'deepseek-chat');
    expect(baseRetentionMs).toBe(5 * 60_000);

    // 8 tool outputs of 10k chars (> 8k threshold): under the minKeep(4)+batchSize(4)=8 limit,
    // so turn 1 is unpruned. Adding a 9th oversized tool output on turn 2 makes Phase 2 want to
    // evict 4 outputs (~11.2k tokens), which is >= UNCACHED_REBUILD_MIN_SAVED_TOKENS (3,000) when cold,
    // yet < REBUILD_MIN_SAVED_TOKENS (16,384) when warm.
    const bigTool = 'a'.repeat(10_000);
    const messages1: ChatMessage[] = [{ role: 'system', content: 'Watcher system prompt' }];
    for (let i = 0; i < 8; i++) {
      messages1.push(
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: `tc-${i}`, name: 'box_exec', arguments: { cmd: `check-${i}` } }],
        },
        { role: 'tool', toolCallId: `tc-${i}`, name: 'box_exec', content: bigTool },
      );
    }
    messages1.push({ role: 'user', content: 'Watcher tick 1' });

    const ac = new AbortController();
    const initialPlan = await planRequestContext(
      tracker,
      spills,
      'watcher',
      messages1,
      null,
      40_000,
      ac.signal,
      scope,
      baseRetentionMs,
    );
    expect(initialPlan.rebuildReason).toBe('none');
    tracker.record({ scope, prefixMessages: initialPlan.messages, at: now }, 0, 24_000);

    // Before learning extended retention, a 15m gap appears cold (15m > 5m) and prunes 4 tool outputs.
    now += 15 * 60_000;
    const tick2Messages: ChatMessage[] = [
      ...messages1,
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc-8', name: 'box_exec', arguments: { cmd: 'check-8' } }],
      },
      { role: 'tool', toolCallId: 'tc-8', name: 'box_exec', content: bigTool },
      { role: 'assistant', content: 'All nominal.' },
      { role: 'user', content: 'Watcher tick 2' },
    ];
    const coldBeforeLearning = await planRequestContext(
      tracker,
      spills,
      'watcher',
      tick2Messages,
      initialPlan.nextSentState,
      40_000,
      ac.signal,
      scope,
      baseRetentionMs,
    );
    expect(coldBeforeLearning.rebuildReason).toBe('tool_pruned');

    // Now simulate the provider actually returning a 98% warm cache hit after the 15m gap
    // (on the unpruned prefix):
    const tick2Baseline = await planRequestContext(
      tracker,
      spills,
      'watcher',
      tick2Messages,
      null,
      128_000,
      ac.signal,
      scope,
      baseRetentionMs,
    );
    tracker.record({ scope, prefixMessages: tick2Baseline.messages, at: now }, 26_500, 27_000);
    expect(tracker.resolveEffectiveRetentionMs(scope, baseRetentionMs)).toBe(16 * 60_000);

    // Next 15m watcher interval: planRequestContext uses effectiveRetentionMs (16m), sees likely-warm,
    // and keeps all 9 historical tool outputs intact (rebuildReason === 'none')!
    now += 15 * 60_000;
    const tick3Messages: ChatMessage[] = [
      ...tick2Messages,
      { role: 'assistant', content: 'Still nominal.' },
      { role: 'user', content: 'Watcher tick 3' },
    ];
    const warmPlan = await planRequestContext(
      tracker,
      spills,
      'watcher',
      tick3Messages,
      tick2Baseline.nextSentState,
      40_000,
      ac.signal,
      scope,
      baseRetentionMs,
    );
    expect(warmPlan.rebuildReason).toBe('none');
    expect(warmPlan.messages.filter((m) => m.role === 'tool')).toHaveLength(9);
    expect(warmPlan.messages.filter((m) => m.role === 'tool').every((m) => m.content === bigTool)).toBe(
      true,
    );
  });

  it('passes stepInputTokens from createStepUsage into contextCacheTracker.record to learn extended retention', () => {
    let now = 50_000;
    const db = makeDb();
    const router = new ModelRouter(db, { forceDemo: true });
    const tracker = new ContextCacheTracker({ now: () => now });
    const offeredTools = snapshotToolCatalog([
      { name: 'ping', description: 'Ping', parameters: { type: 'object', properties: {} } },
    ]);
    const fingerprints = new Map();
    const usageDeps = {
      db,
      router,
      tracer: { startSpan: () => ({ id: 's' }), endSpan: () => {} } as never,
      modelObserver: { isEnabled: () => false, record: () => {} } as never,
      lastObservedContext: new Map(),
      lastRequestFingerprints: fingerprints,
      contextCacheTracker: tracker,
      setSentPrefixState: () => {},
      setLastRequestFingerprint: (k: string, fp: unknown) => fingerprints.set(k, fp),
    };
    const candidate = {
      providerId: 'prov-openai',
      profileId: 'prof-1',
      model: 'deepseek-chat',
      effort: 'default',
      contextWindowTokens: 128_000,
      summaryThresholdTokens: 96_000,
      providerConfig: { id: 'prov-openai', name: 'OpenAI', apiFormat: 'openai' as const, baseUrl: 'https://x', apiKey: 'k' },
    };
    const streamStub = {
      reply: { draft: { text: 'ok' }, firstTokenMs: null },
      reasoning: '',
      toolCalls: [],
      stopReason: 'stop',
    } as never;

    const msgs1: ChatMessage[] = [
      { role: 'system', content: 'Sys' },
      { role: 'user', content: 'Turn 1' },
    ];
    const step1 = createStepUsage(usageDeps, {
      convId: 'main',
      userId: 'u1',
      requestId: 'r1',
      botId: 'main',
      stepIndex: 0,
      stepStartMs: now,
      stepCompactionSeq: 0,
      offeredTools,
      prefixCacheKey: 'main:main:chat',
      plan: {
        messages: msgs1,
        rebuildReason: 'none',
        estimatedTokens: 100,
        selectMessagesForProvider: () => msgs1,
        nextSentState: {
          messages: msgs1,
          sourceHashes: ['a', 'b'],
          rebuiltTokens: 100,
          appends: 0,
        },
      },
      agg: { input: 0, output: 0 },
    });
    step1.record(candidate as never, { input: 20_000, output: 50, cacheRead: 0 }, now + 10);
    step1.commit(candidate, streamStub);

    // 15m later: partial hit (< 50% of input) must NOT extend retention
    now += 15 * 60_000;
    const msgs2: ChatMessage[] = [
      ...msgs1,
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'Turn 2' },
    ];
    const step2 = createStepUsage(usageDeps, {
      convId: 'main',
      userId: 'u1',
      requestId: 'r2',
      botId: 'main',
      stepIndex: 0,
      stepStartMs: now,
      stepCompactionSeq: 0,
      offeredTools,
      prefixCacheKey: 'main:main:chat',
      plan: {
        messages: msgs2,
        rebuildReason: 'none',
        estimatedTokens: 120,
        selectMessagesForProvider: () => msgs2,
        nextSentState: {
          messages: msgs2,
          sourceHashes: ['a', 'b', 'c', 'd'],
          rebuiltTokens: 100,
          appends: 1,
        },
      },
      agg: { input: 0, output: 0 },
    });
    step2.record(candidate as never, { input: 20_000, output: 50, cacheRead: 5_000 }, now + 10);
    step2.commit(candidate, streamStub);
    expect(tracker.resolveEffectiveRetentionMs('prov-openai\ndeepseek-chat', 5 * 60_000)).toBe(
      5 * 60_000,
    );

    // Another 15m later: 95% warm hit -> extends retention to 16m!
    now += 15 * 60_000;
    const msgs3: ChatMessage[] = [
      ...msgs2,
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'Turn 3' },
    ];
    const step3 = createStepUsage(usageDeps, {
      convId: 'main',
      userId: 'u1',
      requestId: 'r3',
      botId: 'main',
      stepIndex: 0,
      stepStartMs: now,
      stepCompactionSeq: 0,
      offeredTools,
      prefixCacheKey: 'main:main:chat',
      plan: {
        messages: msgs3,
        rebuildReason: 'none',
        estimatedTokens: 140,
        selectMessagesForProvider: () => msgs3,
        nextSentState: {
          messages: msgs3,
          sourceHashes: ['a', 'b', 'c', 'd', 'e', 'f'],
          rebuiltTokens: 100,
          appends: 2,
        },
      },
      agg: { input: 0, output: 0 },
    });
    step3.record(candidate as never, { input: 20_000, output: 50, cacheRead: 19_000 }, now + 10);
    step3.commit(candidate, streamStub);
    expect(tracker.resolveEffectiveRetentionMs('prov-openai\ndeepseek-chat', 5 * 60_000)).toBe(
      16 * 60_000,
    );
  });
});
