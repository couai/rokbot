import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { AutomationScheduler, DEFAULT_AUTOMATION_RUN_TIMEOUT_MS } from '../src/kernel/scheduler.js';
import { HostDatabase } from '../src/storage/db.js';

const cleanups: Array<{ scheduler: AutomationScheduler; db: HostDatabase; dir: string }> = [];

function setup(opts?: { runTimeoutMs?: number }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-rt-guard-'));
  const db = new HostDatabase(dir);
  const bus = new EventBus(db);
  const now = Date.now();
  db.insertUser({
    id: 'u-rt',
    username: 'u_rt',
    displayName: 'RT User',
    role: 'admin',
    passwordHash: 'hash',
    avatarDataUrl: null,
    createdAtMs: now,
    updatedAtMs: now,
  });
  db.insertAgent({
    id: 'bot-rt',
    ownerUserId: 'u-rt',
    name: 'Routine Bot',
    title: 'Routine Bot',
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
  const scheduler = new AutomationScheduler(db, bus, opts);
  cleanups.push({ scheduler, db, dir });
  return { db, bus, scheduler };
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

afterEach(() => {
  while (cleanups.length) {
    const item = cleanups.pop()!;
    item.scheduler.stop();
    item.db.close();
    fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

describe('AutomationScheduler in-flight guard, runId status scoping, and timeouts (#477)', () => {
  it('1. skips overlapping cron tick while previous run is still in flight and advances next_run_at_ms', async () => {
    const { db, scheduler } = setup();
    const calls: Array<(v: string) => void> = [];
    scheduler.setTriggerHandler(() => new Promise<string>((resolve) => { calls.push(resolve); }));

    const auto = scheduler.createAutomation('bot-rt', {
      name: 'overlap test',
      cron: '* * * * *',
      timeZone: 'Asia/Shanghai',
      prompt: 'ping',
      enabled: true,
    });
    const t0 = Date.UTC(2026, 11, 28, 8, 0, 0);
    db.db.prepare('UPDATE automations SET next_run_at_ms = ? WHERE id = ?').run(t0, auto.id);

    expect(await scheduler.tick(t0)).toBe(1);
    expect(calls.length).toBe(1);
    expect(scheduler.getAutomation('bot-rt', auto.id)?.lastStatus).toBe('running');

    // Second tick 1 minute later while run #1 is still in flight: skipped, next_run_at_ms advances.
    expect(await scheduler.tick(t0 + 60_000)).toBe(0);
    expect(calls.length).toBe(1);
    const mid = scheduler.getAutomation('bot-rt', auto.id)!;
    expect(mid.lastStatus).toBe('running');
    expect(mid.nextRunAtMs).toBe(t0 + 120_000);

    calls[0]!('preview-1');
    await flushMicrotasks();

    const after = scheduler.getAutomation('bot-rt', auto.id)!;
    expect(after.lastStatus).toBe('ok');
    expect(scheduler.listRuns(auto.id).runs[0]?.status).toBe('succeeded');

    // Next scheduled slot runs normally once run #1 has finished.
    expect(await scheduler.tick(t0 + 120_000)).toBe(1);
    expect(calls.length).toBe(2);
    calls[1]!('preview-2');
    await flushMicrotasks();
    expect(scheduler.getAutomation('bot-rt', auto.id)?.lastStatus).toBe('ok');
  });

  it('2. scopes last_status to the latest run across overlapping tick() + triggerNow() in both finish orders', async () => {
    // Case A: run #1 finishes first -> stays 'running' until run #2 finishes.
    {
      const { db, scheduler } = setup();
      const pending: Array<{ resolve: (v: string) => void; reject: (e: Error) => void }> = [];
      scheduler.setTriggerHandler(
        () => new Promise<string>((resolve, reject) => { pending.push({ resolve, reject }); }),
      );
      const auto = scheduler.createAutomation('bot-rt', {
        name: 'order A',
        cron: '* * * * *',
        prompt: 'ping',
        enabled: true,
      });
      const t0 = Date.UTC(2026, 11, 28, 8, 0, 0);
      db.db.prepare('UPDATE automations SET next_run_at_ms = ? WHERE id = ?').run(t0, auto.id);

      await scheduler.tick(t0);
      const manualPromise = scheduler.triggerNow('bot-rt', auto.id, undefined, 'manual');
      expect(pending.length).toBe(2);

      pending[0]!.resolve('old-ok');
      await flushMicrotasks();
      expect(scheduler.getAutomation('bot-rt', auto.id)?.lastStatus).toBe('running');

      pending[1]!.reject(new Error('latest-boom'));
      await expect(manualPromise).rejects.toThrow('latest-boom');
      expect(scheduler.getAutomation('bot-rt', auto.id)?.lastStatus).toBe('error');
    }

    // Case B: run #2 (latest) finishes first with 'ok', then run #1 (stale) rejects -> final status stays 'ok'.
    {
      const { db, scheduler } = setup();
      const pending: Array<{ resolve: (v: string) => void; reject: (e: Error) => void }> = [];
      scheduler.setTriggerHandler(
        () => new Promise<string>((resolve, reject) => { pending.push({ resolve, reject }); }),
      );
      const auto = scheduler.createAutomation('bot-rt', {
        name: 'order B',
        cron: '* * * * *',
        prompt: 'ping',
        enabled: true,
      });
      const t0 = Date.UTC(2026, 11, 28, 8, 0, 0);
      db.db.prepare('UPDATE automations SET next_run_at_ms = ? WHERE id = ?').run(t0, auto.id);

      await scheduler.tick(t0);
      const manualPromise = scheduler.triggerNow('bot-rt', auto.id, undefined, 'manual');
      expect(pending.length).toBe(2);

      pending[1]!.resolve('latest-ok');
      await manualPromise;
      expect(scheduler.getAutomation('bot-rt', auto.id)?.lastStatus).toBe('running');

      pending[0]!.reject(new Error('stale-error'));
      await flushMicrotasks();
      expect(scheduler.getAutomation('bot-rt', auto.id)?.lastStatus).toBe('ok');
    }
  });

  it('3. sweeps hung tick() runs past timeout, recovers on next tick, and ignores late zombie settlements', async () => {
    const { db, scheduler } = setup();
    expect(DEFAULT_AUTOMATION_RUN_TIMEOUT_MS).toBe(15 * 60_000);
    const calls: Array<(v: string) => void> = [];
    scheduler.setTriggerHandler(() => new Promise<string>((resolve) => { calls.push(resolve); }));

    const auto = scheduler.createAutomation('bot-rt', {
      name: 'hung cron',
      cron: '* * * * *',
      prompt: 'hang',
      enabled: true,
    });
    const t0 = Date.UTC(2026, 11, 28, 8, 0, 0);
    db.db.prepare('UPDATE automations SET next_run_at_ms = ? WHERE id = ?').run(t0, auto.id);

    await scheduler.tick(t0);
    expect(calls.length).toBe(1);
    expect(await scheduler.tick(t0 + 60_000)).toBe(0);
    expect(scheduler.getAutomation('bot-rt', auto.id)?.lastStatus).toBe('running');

    // Past 15m default timeout (e.g. 60m later): swept to failed/error, does not re-fire in same tick.
    const tSweep = t0 + 60 * 60_000;
    expect(await scheduler.tick(tSweep)).toBe(0);
    expect(calls.length).toBe(1);
    expect(scheduler.getAutomation('bot-rt', auto.id)?.lastStatus).toBe('error');
    const firstRun = scheduler.listRuns(auto.id).runs[0]!;
    expect(firstRun.status).toBe('failed');
    expect(firstRun.durationMs).toBe(60 * 60_000);
    expect(firstRun.error).toContain('timed out');

    // Next minute recovers cleanly with run #2.
    expect(await scheduler.tick(tSweep + 60_000)).toBe(1);
    expect(calls.length).toBe(2);
    expect(scheduler.getAutomation('bot-rt', auto.id)?.lastStatus).toBe('running');

    // Late zombie resolution of run #1 is ignored.
    calls[0]!('late-zombie');
    await flushMicrotasks();
    expect(scheduler.getAutomation('bot-rt', auto.id)?.lastStatus).toBe('running');
    const runsAfterZombie = scheduler.listRuns(auto.id).runs;
    const oldRun = runsAfterZombie.find((r) => r.id === firstRun.id)!;
    expect(oldRun.status).toBe('failed');
    expect(oldRun.outputPreview).toBe('');

    calls[1]!('recovered-ok');
    await flushMicrotasks();
    expect(scheduler.getAutomation('bot-rt', auto.id)?.lastStatus).toBe('ok');
  });

  it('4. rejects hung triggerNow() after runTimeoutMs, marks failed/error, and frees the guard', async () => {
    const { scheduler } = setup({ runTimeoutMs: 50 });
    let count = 0;
    scheduler.setTriggerHandler(() => {
      count += 1;
      if (count === 1) {
        return new Promise<string>(() => {
          // never resolves
        });
      }
      return Promise.resolve('ok-after-timeout');
    });

    const auto = scheduler.createAutomation('bot-rt', {
      name: 'manual timeout',
      triggerType: 'manual',
      prompt: 'hang',
      enabled: true,
    });

    await expect(scheduler.triggerNow('bot-rt', auto.id, undefined, 'manual')).rejects.toThrow(/timed out/i);
    expect(scheduler.getAutomation('bot-rt', auto.id)?.lastStatus).toBe('error');
    expect(scheduler.listRuns(auto.id).runs[0]?.status).toBe('failed');

    await scheduler.triggerNow('bot-rt', auto.id, undefined, 'manual');
    expect(scheduler.getAutomation('bot-rt', auto.id)?.lastStatus).toBe('ok');
  });

  it('5. recovers orphaned DB running rows on start() after a simulated host restart', () => {
    const { db, scheduler } = setup();
    const auto = scheduler.createAutomation('bot-rt', {
      name: 'orphan startup',
      cron: '0 * * * *',
      prompt: 'ping',
      enabled: true,
    });
    const startedAt = Date.now() - 10_000;
    db.db
      .prepare("UPDATE automations SET last_status = 'running', last_run_at_ms = ? WHERE id = ?")
      .run(startedAt, auto.id);
    db.db
      .prepare(
        `INSERT INTO automation_runs (id, automation_id, agent_id, trigger, status, started_at_ms, finished_at_ms, duration_ms, error, output_preview)
         VALUES ('run-orphan-1', ?, 'bot-rt', 'cron', 'running', ?, NULL, NULL, NULL, '')`,
      )
      .run(auto.id, startedAt);

    scheduler.start(60_000);
    scheduler.stop();

    expect(scheduler.getAutomation('bot-rt', auto.id)?.lastStatus).toBe('error');
    const run = scheduler.listRuns(auto.id).runs.find((r) => r.id === 'run-orphan-1')!;
    expect(run.status).toBe('failed');
    expect(run.error).toContain('Host restarted');
  });

  it('6. sweeps stale DB-only running rows older than runTimeoutMs via sweepStaleRuns()', () => {
    const { db, scheduler } = setup();
    const auto = scheduler.createAutomation('bot-rt', {
      name: 'stale db row',
      cron: '0 * * * *',
      prompt: 'ping',
      enabled: true,
    });
    const t0 = Date.UTC(2026, 11, 28, 8, 0, 0);
    db.db
      .prepare("UPDATE automations SET last_status = 'running', last_run_at_ms = ? WHERE id = ?")
      .run(t0, auto.id);
    db.db
      .prepare(
        `INSERT INTO automation_runs (id, automation_id, agent_id, trigger, status, started_at_ms, finished_at_ms, duration_ms, error, output_preview)
         VALUES ('run-stale-db-1', ?, 'bot-rt', 'cron', 'running', ?, NULL, NULL, NULL, '')`,
      )
      .run(auto.id, t0);

    // Before timeout: untouched
    expect(scheduler.sweepStaleRuns(t0 + DEFAULT_AUTOMATION_RUN_TIMEOUT_MS - 1)).toBe(0);
    expect(scheduler.getAutomation('bot-rt', auto.id)?.lastStatus).toBe('running');

    // At timeout: swept to failed/error
    expect(scheduler.sweepStaleRuns(t0 + DEFAULT_AUTOMATION_RUN_TIMEOUT_MS)).toBe(1);
    expect(scheduler.getAutomation('bot-rt', auto.id)?.lastStatus).toBe('error');
    const run = scheduler.listRuns(auto.id).runs.find((r) => r.id === 'run-stale-db-1')!;
    expect(run.status).toBe('failed');
    expect(run.durationMs).toBe(DEFAULT_AUTOMATION_RUN_TIMEOUT_MS);
    expect(run.error).toContain('timed out');
  });
});
