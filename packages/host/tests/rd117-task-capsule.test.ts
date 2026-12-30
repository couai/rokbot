import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { syncActiveProgress } from '../src/kernel/live-progress.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

const DAY_MS = 24 * 60 * 60 * 1000;

async function startServer(): Promise<HostServer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-rd117-'));
  const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true, keepaliveMs: 10_000 });
  server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  await server.start(false);
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return server;
}

function insertTask(
  server: HostServer,
  key: string,
  status: string,
  updatedAtMs: number,
  done = false,
): void {
  server.db.db
    .prepare(
      `INSERT INTO agent_tasks (id, agent_id, task_key, title, status, notes, done, read, pinned, kind, created_at_ms, updated_at_ms)
       VALUES (?, 'main', ?, ?, ?, '', ?, 0, 0, 'task', ?, ?)`,
    )
    .run(key, key, `Task ${key}`, status, done ? 1 : 0, updatedAtMs, updatedAtMs);
}

function seedOldDone(server: HostServer, count: number, now: number): void {
  for (let i = 0; i < count; i += 1) {
    insertTask(server, `old-done-${i}`, 'done', now - 3 * DAY_MS, true);
  }
}

describe('RD-117 task capsule: only recent done tasks count in the denominator', () => {
  it('159 stale done + 1 queued -> total=1, open=1, done=0 (old done kept in doneTotal)', async () => {
    const server = await startServer();
    const now = Date.now();
    seedOldDone(server, 159, now);
    insertTask(server, 'open-1', 'queued', now);

    const ap = server.db.recomputeActiveProgress('main') as Record<string, number> | null;
    expect(ap).not.toBeNull();
    expect(ap!.total).toBe(1);
    expect(ap!.open).toBe(1);
    expect(ap!.done).toBe(0);
    expect(ap!.doneTotal).toBe(159);
  });

  it('159 stale done + 1 fresh done (within 24h) -> total=1, done=1, open=0', async () => {
    const server = await startServer();
    const now = Date.now();
    seedOldDone(server, 159, now);
    insertTask(server, 'fresh-done', 'done', now - 1000, true);

    // shouldPersist stays false when there is no open task, so we stub a live worker
    // hook to observe the computed counters (brief: do not touch shouldPersist logic).
    const original = server.db.getLiveWorkersForAgent;
    server.db.getLiveWorkersForAgent = () =>
      [{ workId: 'w-probe', title: 'probe worker', status: 'running' } as never];
    try {
      const ap = server.db.recomputeActiveProgress('main') as Record<string, number> | null;
      expect(ap).not.toBeNull();
      expect(ap!.total).toBe(1);
      expect(ap!.done).toBe(1);
      expect(ap!.open).toBe(0);
      expect(ap!.doneTotal).toBe(160);
    } finally {
      server.db.getLiveWorkersForAgent = original;
    }
  });

  it('canceled tasks are excluded from done and total', async () => {
    const server = await startServer();
    const now = Date.now();
    seedOldDone(server, 10, now);
    insertTask(server, 'canceled-1', 'canceled', now - 1000);
    insertTask(server, 'open-c', 'queued', now);
    const ap = server.db.recomputeActiveProgress('main') as Record<string, number>;
    expect(ap.done).toBe(0);
    expect(ap.total).toBe(1);
    expect(ap.doneTotal).toBe(10);
  });

  it('all done and all older than 24h -> activeProgress is not persisted (null)', async () => {
    const server = await startServer();
    const now = Date.now();
    seedOldDone(server, 160, now);

    expect(server.db.recomputeActiveProgress('main')).toBeNull();
    expect(server.db.getAgentRecord('main')?.activeProgress).toBeNull();
  });

  it('syncActiveProgress does not recompute when only done cards exist', async () => {
    const server = await startServer();
    const now = Date.now();
    seedOldDone(server, 160, now);
    expect(server.db.recomputeActiveProgress('main')).toBeNull();

    const recomputeSpy = vi.spyOn(server.db, 'recomputeActiveProgress');
    const publishSpy = vi.spyOn(server.bus, 'publish');

    syncActiveProgress(server.db, server.bus, server.kernel.planMode, 'main', { publish: true });
    expect(recomputeSpy).not.toHaveBeenCalled();
    // NOTE: syncActiveProgress publishes unconditionally when opts.publish is set
    // (pre-existing behaviour, untouched by RD-117). What matters for the capsule is
    // that activeProgress stays null, so the client renders no capsule.
    expect(server.db.getAgentRecord('main')?.activeProgress ?? null).toBeNull();

    // With an unfinished task present, the same call recomputes (and publishes).
    insertTask(server, 'open-2', 'queued', now);
    syncActiveProgress(server.db, server.bus, server.kernel.planMode, 'main', { publish: true });
    expect(recomputeSpy).toHaveBeenCalledTimes(1);
    expect(publishSpy).toHaveBeenCalled();
    expect(server.db.getAgentRecord('main')?.activeProgress).not.toBeNull();
  });
});
