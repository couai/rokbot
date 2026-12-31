import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { HybridMemoryEngine } from '../src/kernel/engine/memory-engine.js';
import { ProactiveEngine } from '../src/kernel/proactive.js';
import { AutomationScheduler } from '../src/kernel/scheduler.js';
import { HostDatabase } from '../src/storage/db.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function createTempHostEnv(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const db = new HostDatabase(dir);
  const bus = new EventBus(db);
  const now = Date.now();
  db.insertUser({
    id: 'user-w27',
    username: 'user_w27',
    displayName: 'User W27',
    role: 'admin',
    passwordHash: 'hash',
    avatarDataUrl: null,
    createdAtMs: now,
    updatedAtMs: now,
  });
  const insertBot = (id: string, name = `Bot ${id}`) => {
    db.insertAgent({
      id,
      ownerUserId: 'user-w27',
      name,
      title: name,
      description: '',
      instructions: '',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 1,
      avatarShape: 'circle',
      avatarColor: '#2563eb',
      avatarStyle: 'orb',
      isActive: true,
      isRunning: false,
      isComposingMessage: false,
      hasUnread: false,
      unreadCount: 0,
      lastViewedAtMs: 0,
      lastActivityAtMs: 0,
      awaitingUserResponse: null,
      activeProgress: null,
      notificationsEnabled: true,
      notifyOnUpdatesEnabled: true,
      isHiddenFromSidebar: false,
      origin: 'user',
      isGroup: false,
      voice: {},
      createdAtMs: now,
      updatedAtMs: now,
    });
  };
  insertBot('bot-w27');
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db, bus, insertBot };
}

describe('Wave 27D: Memory FTS5 Recall, Proactive Batch Lookup & AutomationScheduler Delete Guard', () => {
  it('HybridMemoryEngine.search recalls exact FTS5 items beyond 250 newer non-matching items and honors category/status filters', () => {
    const { db } = createTempHostEnv('rokbot-w27-mem-');
    const engine = new HybridMemoryEngine(db);

    const oldFact = db.upsertMemoryItem({
      scope: 'agent',
      ownerId: 'bot-w27',
      category: 'fact',
      title: 'Submarine Telemetry Key',
      content: 'Quantum zephyr protocol uses argon phase modulation',
      tags: ['zephyr', 'telemetry'],
      importance: 0.9,
      pinned: false,
      source: 'manual',
      contentHash: 'hash-old-zephyr-fact',
    });
    const oldWrongCat = db.upsertMemoryItem({
      scope: 'agent',
      ownerId: 'bot-w27',
      category: 'reference',
      title: 'Zephyr Reference',
      content: 'Quantum zephyr protocol reference appendix',
      tags: ['zephyr'],
      importance: 0.8,
      pinned: false,
      source: 'manual',
      contentHash: 'hash-old-zephyr-ref',
    });

    // Push both matching items past the top-250 recent window using older updated_at_ms timestamps.
    const oldTs = Date.now() - 10 * 24 * 60 * 60_000;
    db.db
      .prepare('UPDATE memory_items SET created_at_ms = ?, updated_at_ms = ? WHERE id IN (?, ?)')
      .run(oldTs, oldTs, oldFact.id, oldWrongCat.id);

    const fillerBaseTs = Date.now();
    for (let i = 0; i < 265; i++) {
      const item = db.upsertMemoryItem({
        scope: 'agent',
        ownerId: 'bot-w27',
        category: 'fact',
        title: `Routine Note ${i}`,
        content: `Unrelated daily log entry number ${i} about groceries and weather`,
        tags: ['daily'],
        importance: 0.5,
        pinned: false,
        source: 'manual',
        contentHash: `hash-filler-${i}`,
      });
      db.db
        .prepare('UPDATE memory_items SET updated_at_ms = ? WHERE id = ?')
        .run(fillerBaseTs + i, item.id);
    }

    // Verify the top-250 list truly excludes the older item before search.
    const top250Ids = new Set(
      db.listMemoryItemsForOwners([{ scope: 'agent', ownerId: 'bot-w27' }], 250).map((m) => m.id),
    );
    expect(top250Ids.has(oldFact.id)).toBe(false);
    expect(top250Ids.has(oldWrongCat.id)).toBe(false);

    // Default search (fallback Jaccard + FTS5 path) finds both beyond-250 FTS5 items.
    const hits = engine.search({
      scope: 'agent',
      agentId: 'bot-w27',
      userId: 'user-w27',
      query: 'quantum zephyr protocol',
      limit: 12,
    });
    expect(hits.map((h) => h.id)).toContain(oldFact.id);
    expect(hits.map((h) => h.id)).toContain(oldWrongCat.id);

    // Fast-path (limit <= ftsRanks.size) also recalls the older exact match.
    const fastHits = engine.search({
      scope: 'agent',
      agentId: 'bot-w27',
      userId: 'user-w27',
      query: 'quantum zephyr protocol',
      limit: 1,
    });
    expect(fastHits).toHaveLength(1);
    expect(fastHits[0]!.id).toBe(oldFact.id);

    // Category filter applies identically to hydrated FTS5 candidates.
    const filteredHits = engine.search({
      scope: 'agent',
      agentId: 'bot-w27',
      userId: 'user-w27',
      query: 'quantum zephyr protocol',
      category: 'fact',
      limit: 12,
    });
    expect(filteredHits.map((h) => h.id)).toContain(oldFact.id);
    expect(filteredHits.map((h) => h.id)).not.toContain(oldWrongCat.id);
  });

  it('ProactiveEngine.getLastUserInteractionAtMsBatch returns accurate per-bot timestamps across mixed entries using indexed lookups', () => {
    const { db, insertBot } = createTempHostEnv('rokbot-w27-proactive-');
    insertBot('bot-msg');
    insertBot('bot-att');
    insertBot('bot-voice');
    insertBot('bot-none');

    const engine = new ProactiveEngine(db);
    const t0 = 1_750_000_000_000;

    // bot-msg: older user message followed by assistant, tool-call, and branched user entries
    db.appendTranscriptEntry('bot-msg', {
      kind: 'message',
      id: 'msg-u-1',
      role: 'user',
      content: 'hello',
      timestampMs: t0 + 1_000,
    });
    for (let i = 0; i < 15; i++) {
      db.appendTranscriptEntry('bot-msg', {
        kind: 'message',
        id: `msg-a-${i}`,
        role: 'assistant',
        content: `reply ${i}`,
        timestampMs: t0 + 2_000 + i * 100,
      });
    }
    db.appendTranscriptEntry('bot-msg', {
      kind: 'tool-call',
      id: 'tc-1',
      toolName: 'Read',
      timestampMs: t0 + 9_000,
    } as never);
    db.appendTranscriptEntry('bot-msg', {
      kind: 'message',
      id: 'msg-u-branched',
      role: 'user',
      content: 'branched user msg',
      branched: true,
      timestampMs: t0 + 20_000,
    });

    // bot-att: user message at +1000, user-attachment at +4500, assistant at +9500
    db.appendTranscriptEntry('bot-att', {
      kind: 'message',
      id: 'att-u-1',
      role: 'user',
      content: 'see file',
      timestampMs: t0 + 1_000,
    });
    db.appendTranscriptEntry('bot-att', {
      kind: 'user-attachment',
      id: 'att-1',
      timestampMs: t0 + 4_500,
    } as never);
    db.appendTranscriptEntry('bot-att', {
      kind: 'message',
      id: 'att-a-1',
      role: 'assistant',
      content: 'got it',
      timestampMs: t0 + 9_500,
    });

    // bot-voice: voice-call at +7000, branched voice-call at +15000
    db.appendTranscriptEntry('bot-voice', {
      kind: 'user-attachment',
      id: 'vc-att-1',
      timestampMs: t0 + 3_000,
    } as never);
    db.appendTranscriptEntry('bot-voice', {
      kind: 'voice-call',
      id: 'vc-1',
      timestampMs: t0 + 7_000,
    } as never);
    db.appendTranscriptEntry('bot-voice', {
      kind: 'voice-call',
      id: 'vc-branched',
      branched: true,
      timestampMs: t0 + 15_000,
    } as never);

    // bot-none: only assistant + tool + branched entries
    db.appendTranscriptEntry('bot-none', {
      kind: 'message',
      id: 'none-a-1',
      role: 'assistant',
      content: 'proactive ping',
      timestampMs: t0 + 5_000,
    });
    db.appendTranscriptEntry('bot-none', {
      kind: 'message',
      id: 'none-u-branched',
      role: 'user',
      content: 'branched',
      branched: true,
      timestampMs: t0 + 8_000,
    });

    const batch = engine.getLastUserInteractionAtMsBatch([
      'bot-msg',
      'bot-att',
      'bot-voice',
      'bot-none',
      'bot-msg', // duplicate should be deduped cleanly
      '',
    ]);

    expect(batch.get('bot-msg')).toBe(t0 + 1_000);
    expect(batch.get('bot-att')).toBe(t0 + 4_500);
    expect(batch.get('bot-voice')).toBe(t0 + 7_000);
    expect(batch.get('bot-none')).toBe(0);
    expect(batch.size).toBe(4);

    // Exact parity with single-bot lookup
    for (const id of ['bot-msg', 'bot-att', 'bot-voice', 'bot-none']) {
      expect(batch.get(id)).toBe(engine.getLastUserInteractionAtMs(id));
    }

    // Verify SQLite uses idx_transcript_agent_branched_kind_seq without window/temp B-tree scans
    const planMsg = db.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT timestamp_ms AS ts FROM transcript_entries
         WHERE agent_id = ? AND branched = 0 AND kind = 'message' AND payload_json LIKE '%"role":"user"%'
         ORDER BY seq DESC LIMIT 1`,
      )
      .all('bot-msg') as Array<{ detail?: string }>;
    const planText = planMsg.map((r) => String(r.detail ?? '')).join(' ');
    expect(planText).toContain('idx_transcript_agent_branched_kind_seq');
    expect(planText).not.toContain('TEMP B-TREE');
  });

  it('AutomationScheduler.deleteAutomation marks in-flight runs settled and prevents late finishRun or status publish', async () => {
    const { db, bus } = createTempHostEnv('rokbot-w27-sched-');
    const scheduler = new AutomationScheduler(db, bus, { runTimeoutMs: 60_000 });
    cleanups.push(() => scheduler.stop());

    let resolveCronRun!: (val: string) => void;
    let rejectManualRun!: (err: Error) => void;
    const timeoutCleanups: string[] = [];
    scheduler.setRunTimeoutCleanupHandler((run) => {
      timeoutCleanups.push(run.runId);
    });

    const cronAuto = scheduler.createAutomation('bot-w27', {
      name: 'In-flight Cron',
      cron: '* * * * *',
      prompt: 'run cron',
      enabled: true,
    });
    // Force due immediately
    db.db.prepare('UPDATE automations SET next_run_at_ms = ? WHERE id = ?').run(1_000, cronAuto.id);

    const manualAuto = scheduler.createAutomation('bot-w27', {
      name: 'In-flight Manual',
      triggerType: 'manual',
      prompt: 'run manual',
      enabled: true,
    });

    scheduler.setTriggerHandler(async (_agentId, _prompt, automationId) => {
      if (automationId === cronAuto.id) {
        return new Promise<string>((resolve) => {
          resolveCronRun = resolve;
        });
      }
      return new Promise<string>((_resolve, reject) => {
        rejectManualRun = reject;
      });
    });

    // 1. Start in-flight cron run via tick()
    const ran = await scheduler.tick(2_000);
    expect(ran).toBe(1);

    const internalInFlight = (scheduler as unknown as {
      inFlightRuns: Map<string, Map<string, { runId: string; settled: boolean }>>;
    }).inFlightRuns;
    const cronRuns = Array.from(internalInFlight.get(cronAuto.id)?.values() ?? []);
    expect(cronRuns).toHaveLength(1);
    const cronRunObj = cronRuns[0]!;
    expect(cronRunObj.settled).toBe(false);

    // 2. Start in-flight manual run via triggerNow()
    const manualPromise = scheduler.triggerNow('bot-w27', manualAuto.id);
    // Yield a microtask so triggerNow inserts the run and registers inFlightRuns
    await Promise.resolve();
    const manualRuns = Array.from(internalInFlight.get(manualAuto.id)?.values() ?? []);
    expect(manualRuns).toHaveLength(1);
    const manualRunObj = manualRuns[0]!;
    expect(manualRunObj.settled).toBe(false);

    // 3. Delete both automations while their promises are still pending
    expect(scheduler.deleteAutomation('bot-w27', cronAuto.id)).toBe(true);
    expect(scheduler.deleteAutomation('bot-w27', manualAuto.id)).toBe(true);

    // Both in-flight run objects must be marked settled and removed from tracking
    expect(cronRunObj.settled).toBe(true);
    expect(manualRunObj.settled).toBe(true);
    expect(internalInFlight.has(cronAuto.id)).toBe(false);
    expect(internalInFlight.has(manualAuto.id)).toBe(false);

    // Record events & DB state after deletion
    const publishedAfterDelete: Array<{ topic: string; data: unknown }> = [];
    const origPublish = bus.publish.bind(bus);
    vi.spyOn(bus, 'publish').mockImplementation((topic, data, scope) => {
      publishedAfterDelete.push({ topic, data });
      return origPublish(topic, data, scope);
    });
    const finishSpy = vi.spyOn(scheduler as unknown as { finishRun: (...args: unknown[]) => boolean }, 'finishRun');
    const cleanupsBeforeSettle = timeoutCleanups.length;

    // 4. Now resolve the cron promise and reject the manual promise
    resolveCronRun('late output');
    rejectManualRun(new Error('late failure'));
    await expect(manualPromise).rejects.toThrow('late failure');
    await Promise.resolve();
    await Promise.resolve();

    // Neither finishRun nor any bus status/tray/activity event should fire after deletion
    expect(finishSpy).not.toHaveBeenCalled();
    expect(publishedAfterDelete).toHaveLength(0);
    expect(timeoutCleanups).toHaveLength(cleanupsBeforeSettle);
    expect(db.listTrays('user-w27')).toHaveLength(0);
    expect(db.listActivityInbox('user-w27')).toHaveLength(0);
  });

  it('AutomationScheduler.settleInFlightRun refuses to finish or publish if automation was deleted directly from DB', async () => {
    const { db, bus } = createTempHostEnv('rokbot-w27-sched-dbdel-');
    const scheduler = new AutomationScheduler(db, bus, { runTimeoutMs: 60_000 });
    cleanups.push(() => scheduler.stop());

    let resolveRun!: (val: string) => void;
    const auto = scheduler.createAutomation('bot-w27', {
      name: 'Direct DB Delete',
      cron: '* * * * *',
      prompt: 'ping',
      enabled: true,
    });
    db.db.prepare('UPDATE automations SET next_run_at_ms = ? WHERE id = ?').run(1_000, auto.id);
    scheduler.setTriggerHandler(
      async () =>
        new Promise<string>((resolve) => {
          resolveRun = resolve;
        }),
    );

    await scheduler.tick(2_000);

    // Delete directly from DB without calling scheduler.deleteAutomation
    db.db.prepare('DELETE FROM automations WHERE id = ?').run(auto.id);

    const published: Array<{ topic: string; data: unknown }> = [];
    vi.spyOn(bus, 'publish').mockImplementation((topic, data) => {
      published.push({ topic, data });
    });
    const finishSpy = vi.spyOn(scheduler as unknown as { finishRun: (...args: unknown[]) => boolean }, 'finishRun');

    resolveRun('should be ignored');
    await Promise.resolve();
    await Promise.resolve();

    expect(finishSpy).not.toHaveBeenCalled();
    expect(published).toHaveLength(0);
  });
});
