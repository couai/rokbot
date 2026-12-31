import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { ProactiveEngine } from '../src/kernel/proactive.js';
import { AutomationScheduler } from '../src/kernel/scheduler.js';
import { PluginTriggerEngine } from '../src/plugins/triggers.js';
import { HostDatabase } from '../src/storage/db.js';

const cleanups: Array<() => void> = [];

function makeTestEnv(prefix = 'rokbot-w9-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const db = new HostDatabase(dir);
  const bus = new EventBus(db);
  const now = Date.now();
  db.insertUser({
    id: 'u1',
    username: 'user1',
    displayName: 'User 1',
    role: 'admin',
    passwordHash: 'hash',
    avatarDataUrl: null,
    createdAtMs: now,
    updatedAtMs: now,
  });
  const insertBot = (id: string, name = id) => {
    db.insertAgent({
      id,
      ownerUserId: 'u1',
      name,
      title: name,
      description: '',
      instructions: '',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 1,
      avatarShape: 'circle',
      avatarColor: 'blue',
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
  insertBot('bot-1', 'Bot 1');
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { db, bus, insertBot };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

describe('PluginTriggerEngine concurrent oneShot claim/serialization & bounded cooldowns', () => {
  it('serializes concurrent oneShot dispatches, claims enabled=false before awaiting wakeBot, and fires only once', async () => {
    const { db, bus } = makeTestEnv('rokbot-w9-trg-');
    const wakeEntered = Promise.withResolvers<void>();
    const wakeRelease = Promise.withResolvers<void>();
    let wakeCalls = 0;

    const engine = new PluginTriggerEngine(db, {
      bus,
      wakeBot: async () => {
        wakeCalls += 1;
        wakeEntered.resolve();
        await wakeRelease.promise;
        return { ok: true };
      },
    });
    engine.registerPluginMeta('test-plg', {
      id: 'test-plg',
      builtin: true,
      permissions: { botWake: true, notifications: true },
    });

    const trg = engine.createTrigger(
      {
        name: 'Once',
        pluginId: 'test-plg',
        events: ['task_done', 'waiting_for_user'],
        action: 'wake',
        agentId: 'bot-1',
        oneShot: true,
        cooldownMs: 0,
      },
      { userId: 'u1', role: 'admin' },
    );

    const p1 = engine.handleEvent({
      pluginId: 'test-plg',
      event: 'task_done',
      ownerUserId: 'u1',
      data: { conversationId: 'conv-a' },
    });
    await wakeEntered.promise;

    // While wakeBot is still in-flight, the oneShot trigger is already claimed (enabled=false) in the store.
    const midState = engine.listTriggers({ userId: 'u1' }).find((t) => t.id === trg.id)!;
    expect(midState.enabled).toBe(false);

    // Concurrent second event arrives while first dispatch is in-flight.
    const p2 = engine.handleEvent({
      pluginId: 'test-plg',
      event: 'waiting_for_user',
      ownerUserId: 'u1',
      data: { conversationId: 'conv-b' },
    });

    wakeRelease.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(wakeCalls).toBe(1);
    expect(r1.fired).toHaveLength(1);
    expect(r1.fired?.[0]?.ok).toBe(true);
    expect(r2.fired).toHaveLength(0);

    const finalState = engine.listTriggers({ userId: 'u1' }).find((t) => t.id === trg.id)!;
    expect(finalState.enabled).toBe(false);
    expect(finalState.firedCount).toBe(1);
  });

  it('rolls back oneShot enabled=true when wakeBot fails or throws, allowing subsequent retry', async () => {
    const { db, bus } = makeTestEnv('rokbot-w9-trg-rb-');
    let mode: 'throw' | 'fail' | 'ok' = 'throw';
    let wakeCalls = 0;

    const engine = new PluginTriggerEngine(db, {
      bus,
      wakeBot: async () => {
        wakeCalls += 1;
        if (mode === 'throw') throw new Error('dispatch failed before send');
        if (mode === 'fail') return { ok: false, reason: 'busy' };
        return { ok: true };
      },
    });
    engine.registerPluginMeta('test-plg', {
      id: 'test-plg',
      builtin: true,
      permissions: { botWake: true },
    });

    const trg = engine.createTrigger(
      {
        name: 'Retryable Once',
        pluginId: 'test-plg',
        events: ['done'],
        action: 'wake',
        agentId: 'bot-1',
        oneShot: true,
        cooldownMs: 0,
      },
      { userId: 'u1', role: 'admin' },
    );

    const resThrow = await engine.handleEvent({ pluginId: 'test-plg', event: 'done', ownerUserId: 'u1' });
    expect(resThrow.fired?.[0]?.ok).toBe(false);
    expect(engine.listTriggers({ userId: 'u1' }).find((t) => t.id === trg.id)?.enabled).toBe(true);

    mode = 'fail';
    const resFail = await engine.handleEvent({ pluginId: 'test-plg', event: 'done', ownerUserId: 'u1' });
    expect(resFail.fired?.[0]?.ok).toBe(false);
    expect(engine.listTriggers({ userId: 'u1' }).find((t) => t.id === trg.id)?.enabled).toBe(true);

    mode = 'ok';
    const resOk = await engine.handleEvent({ pluginId: 'test-plg', event: 'done', ownerUserId: 'u1' });
    expect(resOk.fired?.[0]?.ok).toBe(true);
    const finalTrg = engine.listTriggers({ userId: 'u1' }).find((t) => t.id === trg.id)!;
    expect(finalTrg.enabled).toBe(false);
    expect(finalTrg.firedCount).toBe(3);
    expect(wakeCalls).toBe(3);
  });

  it('enforces max size LRU eviction and idle TTL expiration on cooldowns Map', async () => {
    const { db, bus } = makeTestEnv('rokbot-w9-cd-');
    let nowMs = 1_000_000;
    const wokenConvs: string[] = [];

    const engine = new PluginTriggerEngine(db, {
      bus,
      now: () => nowMs,
      maxCooldownEntries: 3,
      cooldownIdleTtlMs: 10_000,
      wakeBot: async (_aid, _uid, prompt) => {
        const match = /conv-\d/.exec(prompt);
        wokenConvs.push(match?.[0] ?? 'unknown');
        return { ok: true };
      },
    });
    engine.registerPluginMeta('test-plg', {
      id: 'test-plg',
      builtin: true,
      permissions: { botWake: true },
    });

    engine.createTrigger(
      {
        name: 'Cooldown Test',
        pluginId: 'test-plg',
        events: ['ping'],
        action: 'wake',
        agentId: 'bot-1',
        promptTemplate: 'event {{conversationId}}',
        cooldownMs: 5_000,
      },
      { userId: 'u1', role: 'admin' },
    );

    const cooldownMap = (engine as unknown as { cooldowns: Map<string, number> }).cooldowns;

    // Fire for 4 distinct conversations at +100ms steps -> cap=3 evicts conv-1.
    for (let i = 1; i <= 4; i += 1) {
      nowMs += 100;
      await engine.handleEvent({
        pluginId: 'test-plg',
        event: 'ping',
        ownerUserId: 'u1',
        data: { conversationId: `conv-${i}` },
      });
    }
    expect(cooldownMap.size).toBe(3);
    expect(wokenConvs).toEqual(['conv-1', 'conv-2', 'conv-3', 'conv-4']);

    // conv-4 is still in cooldown (< 5000ms), so it is skipped.
    nowMs += 100;
    const skippedRes = await engine.handleEvent({
      pluginId: 'test-plg',
      event: 'ping',
      ownerUserId: 'u1',
      data: { conversationId: 'conv-4' },
    });
    expect(skippedRes.fired).toHaveLength(0);

    // conv-1 was evicted by maxCooldownEntries=3, so it fires again even within 5000ms.
    const evictedRes = await engine.handleEvent({
      pluginId: 'test-plg',
      event: 'ping',
      ownerUserId: 'u1',
      data: { conversationId: 'conv-1' },
    });
    expect(evictedRes.fired).toHaveLength(1);
    expect(cooldownMap.size).toBe(3);

    // Advance past idle TTL (10_000ms): stale entries are evicted on next access/insert.
    nowMs += 15_000;
    await engine.handleEvent({
      pluginId: 'test-plg',
      event: 'ping',
      ownerUserId: 'u1',
      data: { conversationId: 'conv-5' },
    });
    expect(cooldownMap.size).toBe(1);
  });
});

describe('AutomationScheduler single timeout cleanup & bounded latestRunIdByAutomation', () => {
  it('invokes runTimeoutCleanupFn at most once when sweepStaleRunsInternal races ahead of triggerNow timeout', async () => {
    const { db, bus } = makeTestEnv('rokbot-w9-sched-race-');
    const scheduler = new AutomationScheduler(db, bus, { runTimeoutMs: 60 });
    cleanups.push(() => scheduler.stop());

    const cleanupCalls: Array<{ runId: string; automationId: string; agentId: string }> = [];
    scheduler.setRunTimeoutCleanupHandler((run) => {
      cleanupCalls.push(run);
    });
    scheduler.setTriggerHandler(
      () =>
        new Promise<string>(() => {
          // hang indefinitely
        }),
    );

    const auto = scheduler.createAutomation('bot-1', {
      name: 'Hang Race',
      triggerType: 'manual',
      prompt: 'hang',
      enabled: true,
    });

    const triggerPromise = scheduler.triggerNow('bot-1', auto.id, undefined, 'manual');
    // Immediately sweep with a timestamp past runTimeoutMs so sweepStaleRunsInternal settles it first.
    const swept = scheduler.sweepStaleRuns(Date.now() + 1_000);
    expect(swept).toBe(1);
    expect(cleanupCalls).toHaveLength(1);

    // When triggerNow's internal timeout promise rejects, runTimeoutCleanupFn must NOT fire a second time.
    await expect(triggerPromise).rejects.toThrow(/timed out/i);
    expect(cleanupCalls).toHaveLength(1);
  });

  it('invokes runTimeoutCleanupFn once when triggerNow times out first, and never on non-timeout errors', async () => {
    const { db, bus } = makeTestEnv('rokbot-w9-sched-once-');
    const scheduler = new AutomationScheduler(db, bus, { runTimeoutMs: 30 });
    cleanups.push(() => scheduler.stop());

    const cleanupCalls: string[] = [];
    scheduler.setRunTimeoutCleanupHandler((run) => cleanupCalls.push(run.runId));

    let mode: 'hang' | 'err' = 'hang';
    scheduler.setTriggerHandler(() => {
      if (mode === 'hang') return new Promise<string>(() => {});
      return Promise.reject(new Error('normal failure'));
    });

    const auto = scheduler.createAutomation('bot-1', {
      name: 'Timeout Then Error',
      triggerType: 'manual',
      prompt: 'go',
      enabled: true,
    });

    await expect(scheduler.triggerNow('bot-1', auto.id, undefined, 'manual')).rejects.toThrow(/timed out/i);
    expect(cleanupCalls).toHaveLength(1);
    expect(scheduler.sweepStaleRuns(Date.now() + 10_000)).toBe(0);
    expect(cleanupCalls).toHaveLength(1);

    mode = 'err';
    await expect(scheduler.triggerNow('bot-1', auto.id, undefined, 'manual')).rejects.toThrow('normal failure');
    expect(cleanupCalls).toHaveLength(1);
  });

  it('prunes latestRunIdByAutomation on settle/delete and caps at maxLatestRunEntries', async () => {
    const { db, bus } = makeTestEnv('rokbot-w9-sched-cap-');
    const scheduler = new AutomationScheduler(db, bus, { maxLatestRunEntries: 3 });
    cleanups.push(() => scheduler.stop());

    const pending: Array<() => void> = [];
    scheduler.setTriggerHandler(
      () =>
        new Promise<string>((resolve) => {
          pending.push(() => resolve('ok'));
        }),
    );

    const autos = Array.from({ length: 5 }, (_, idx) =>
      scheduler.createAutomation('bot-1', {
        name: `Auto ${idx}`,
        triggerType: 'manual',
        prompt: 'run',
        enabled: true,
      }),
    );

    const latestMap = (scheduler as unknown as { latestRunIdByAutomation: Map<string, string> }).latestRunIdByAutomation;
    const runPromises = autos.map((a) => scheduler.triggerNow('bot-1', a.id, undefined, 'manual'));
    expect(latestMap.size).toBeLessThanOrEqual(3);

    while (pending.length > 0) pending.shift()!();
    await Promise.all(runPromises);

    // After all runs settle, latestRunIdByAutomation is completely pruned.
    expect(latestMap.size).toBe(0);
  });
});

describe('ProactiveEngine.runTick() batching and post-trigger last_sent_at_ms updates', () => {
  it('batches last-user-interaction SQLite lookup into a single query across active agents with exact semantics', async () => {
    const { db, insertBot } = makeTestEnv('rokbot-w9-pro-batch-');
    const t0 = 1_700_000_000_000;
    const DAY = 86_400_000;
    const HOUR = 3_600_000;

    insertBot('bot-msg', 'Msg Bot');
    insertBot('bot-att', 'Attachment Bot');
    insertBot('bot-voice', 'Voice Bot');
    insertBot('bot-dormant', 'Dormant Bot');

    for (const id of ['bot-msg', 'bot-att', 'bot-voice', 'bot-dormant']) {
      db.db
        .prepare(
          `INSERT INTO proactive_configs (agent_id, enabled, cooldown_minutes, max_daily_messages, quiet_hours_mode, last_sent_at_ms, updated_at_ms)
           VALUES (?, 1, 60, 10, 'off', 0, ?)`,
        )
        .run(id, t0 - 20 * DAY);
    }

    // bot-msg: active user message at t0, plus newer assistant & branched user message that MUST be ignored
    db.appendTranscriptEntry('bot-msg', { kind: 'message', id: 'm1', role: 'user', content: 'hi', timestampMs: t0 });
    db.appendTranscriptEntry('bot-msg', { kind: 'message', id: 'm2', role: 'assistant', content: 'hey', timestampMs: t0 + 10 * DAY });
    db.appendTranscriptEntry('bot-msg', { kind: 'message', id: 'm3', role: 'user', content: 'branched', branched: true, timestampMs: t0 + 10 * DAY });

    // bot-att: recent user-attachment at t0
    db.appendTranscriptEntry('bot-att', { kind: 'user-attachment', id: 'a1', timestampMs: t0 } as any);

    // bot-voice: recent voice-call at t0
    db.appendTranscriptEntry('bot-voice', { kind: 'voice-call', id: 'v1', timestampMs: t0 } as any);

    // bot-dormant: old user message 20 days ago -> dormant at t0 + 2h
    db.appendTranscriptEntry('bot-dormant', { kind: 'message', id: 'd1', role: 'user', content: 'old', timestampMs: t0 - 20 * DAY });

    const prepareSpy = vi.spyOn(db.db, 'prepare');
    const fired: string[] = [];
    const engine = new ProactiveEngine(db);
    engine.setTriggerHandler(async (agentId) => {
      fired.push(agentId);
    });

    const count = await engine.tick(t0 + 2 * HOUR);
    expect(count).toBe(3);
    expect(fired.sort()).toEqual(['bot-att', 'bot-msg', 'bot-voice']);

    const transcriptQueries = prepareSpy.mock.calls
      .map(([sql]) => String(sql))
      .filter((sql) => sql.includes('FROM transcript_entries'));
    const fullPartitionScans = transcriptQueries.filter((sql) => sql.includes('ROW_NUMBER()'));
    const indexedLimit1Queries = transcriptQueries.filter(
      (sql) => sql.includes('LIMIT 1') && (sql.includes('user-attachment') || sql.includes('voice-call') || sql.includes('"role":"user"')),
    );
    // Uses 3 prepared indexed LIMIT 1 statements reused across all 4 active bots (instead of 3 * 4 = 12 prepares or full-history ROW_NUMBER() partition scans).
    expect(fullPartitionScans).toHaveLength(0);
    expect(indexedLimit1Queries).toHaveLength(3);
  });

  it('updates last_sent_at_ms only after onTrigger succeeds and does not suppress window when onTrigger fails', async () => {
    const { db } = makeTestEnv('rokbot-w9-pro-fail-');
    const t0 = 1_700_000_000_000;
    const HOUR = 3_600_000;

    db.db
      .prepare(
        `INSERT INTO proactive_configs (agent_id, enabled, cooldown_minutes, max_daily_messages, quiet_hours_mode, last_sent_at_ms, updated_at_ms)
         VALUES ('bot-1', 1, 60, 10, 'off', 0, ?)`,
      )
      .run(t0);
    db.appendTranscriptEntry('bot-1', {
      kind: 'message',
      id: 'u-msg',
      role: 'user',
      content: 'ping me later',
      timestampMs: t0,
    });

    let shouldFail = true;
    let lastSentDuringHandler: number | null = null;
    const engine = new ProactiveEngine(db);
    engine.setTriggerHandler(async () => {
      const row = db.db
        .prepare('SELECT last_sent_at_ms FROM proactive_configs WHERE agent_id = ?')
        .get('bot-1') as { last_sent_at_ms: number };
      lastSentDuringHandler = row.last_sent_at_ms;
      if (shouldFail) throw new Error('wake failed');
    });

    // First tick fails inside onTrigger -> last_sent_at_ms stays 0 and no 'sent' history recorded.
    const t1 = t0 + 2 * HOUR;
    expect(await engine.tick(t1)).toBe(0);
    expect(lastSentDuringHandler).toBe(0);
    const rowAfterFail = db.db
      .prepare('SELECT last_sent_at_ms FROM proactive_configs WHERE agent_id = ?')
      .get('bot-1') as { last_sent_at_ms: number };
    expect(rowAfterFail.last_sent_at_ms).toBe(0);
    expect(db.getJsonScope<Array<{ decision: string }>>('proactive_history:u1', [])).toHaveLength(0);

    // Immediate retry 1 minute later (well inside 60m cooldown) succeeds because failure didn't suppress the window.
    shouldFail = false;
    const t2 = t1 + 60_000;
    expect(await engine.tick(t2)).toBe(1);
    expect(lastSentDuringHandler).toBe(0);
    const rowAfterOk = db.db
      .prepare('SELECT last_sent_at_ms FROM proactive_configs WHERE agent_id = ?')
      .get('bot-1') as { last_sent_at_ms: number };
    expect(rowAfterOk.last_sent_at_ms).toBe(t2);
    const histAfterOk = db.getJsonScope<Array<{ decision: string }>>('proactive_history:u1', []);
    expect(histAfterOk.filter((h) => h.decision === 'sent')).toHaveLength(1);

    // Subsequent tick inside cooldown is properly blocked.
    expect(await engine.tick(t2 + 10 * 60_000)).toBe(0);
  });
});
