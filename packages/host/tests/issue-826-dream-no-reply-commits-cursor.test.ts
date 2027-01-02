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

/**
 * Dream consolidation must not be recorded as a successful dream when the memory LLM produced
 * no reply. `runDreamConsolidation` unconditionally writes
 *   { lastDreamAtMs: now, itemsSinceDream: 0, lastError: null }
 * after `if (rawReply) { applyOperations }`, so an unavailable / timed-out memory LLM:
 *   - pushes `lastDreamAtMs` (next non-forced dream waits `dreamIntervalHours`, default 24h),
 *   - resets `itemsSinceDream` (the `dreamMinNewItems` threshold is defeated),
 *   - leaves `lastError` null (no trace in the admin UI / logs).
 * `extractIncrementalForAgent` and `noteWorkerSettled` both record the failure; dream does not.
 */

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeTempDb(agentIds: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-dream-cursor-'));
  const db = new HostDatabase(dir);
  const now = Date.now();
  db.db
    .prepare(
      "INSERT INTO users (id, username, display_name, password_hash, role, created_at_ms, updated_at_ms) VALUES ('u1', 'u1', 'U1', 'h', 'admin', ?, ?)",
    )
    .run(now, now);
  for (const id of agentIds) {
    db.db
      .prepare(
        "INSERT INTO agents (id, name, owner_user_id, is_group, created_at_ms, updated_at_ms) VALUES (?, ?, 'u1', 0, ?, ?)",
      )
      .run(id, id, now, now);
  }
  db.saveMemoryConfig({ enabled: true, autoDreamEnabled: true, fallbackToChatModel: true });
  return {
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function seedItems(db: HostDatabase, agentId: string, n = 3) {
  for (let i = 0; i < n; i += 1) {
    db.upsertMemoryItem({
      scope: 'agent',
      ownerId: agentId,
      category: 'fact',
      title: `Fact ${i}`,
      content: `Durable fact ${i} for ${agentId}: staging endpoint ${i}.internal:6380`,
      tags: [],
      importance: 1,
      pinned: false,
      source: 'manual',
      contentHash: `hash-${agentId}-${i}`,
    });
  }
  db.upsertMemoryExtractionCursor(agentId, { itemsSinceDream: n, lastDreamAtMs: 0 });
}

describe('runDreamConsolidation must not commit a successful dream when the memory LLM yielded no reply', () => {
  it('streamMemoryLlmFn resolves null (no memory route / provider down): cursor untouched, error recorded', async () => {
    const { db, cleanup } = makeTempDb(['bot-null']);
    cleanups.push(cleanup);
    seedItems(db, 'bot-null');
    const before = db.getMemoryExtractionCursor('bot-null');
    expect(before.itemsSinceDream).toBe(3);

    const ctrl = new MemoryExtractionController({
      db,
      bus: new EventBus(db),
      memoryEngine: new HybridMemoryEngine(db),
      isDemoLlmMode: () => false,
      getVaultPlaintexts: () => [],
      streamMemoryLlmFn: async () => null,
    });

    const res = await ctrl.runDreamConsolidation({ agentId: 'bot-null', force: true });
    expect(res.ok).toBe(true);

    const after = db.getMemoryExtractionCursor('bot-null');
    // The dream produced nothing; it must not look like it ran.
    expect(after.lastDreamAtMs).toBe(before.lastDreamAtMs);
    expect(after.itemsSinceDream).toBe(3);
    expect(after.lastError).toBeTruthy();
  });

  it('memory LLM exceeds the 30s budget (abort): cursor untouched, error recorded', async () => {
    const { db, cleanup } = makeTempDb(['bot-slow']);
    cleanups.push(cleanup);
    seedItems(db, 'bot-slow');
    const before = db.getMemoryExtractionCursor('bot-slow');

    const ctrl = new MemoryExtractionController({
      db,
      bus: new EventBus(db),
      memoryEngine: new HybridMemoryEngine(db),
      isDemoLlmMode: () => false,
      getVaultPlaintexts: () => [],
      // Never resolves before the abort fires; honours the signal like a real provider stream.
      streamMemoryLlmFn: (_p: MemoryLlmStreamParams) =>
        new Promise<string | null>((_resolve, reject) => {
          _p.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
        }),
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = ctrl.runDreamConsolidation({ agentId: 'bot-slow', force: true });
    await vi.advanceTimersByTimeAsync(31_000);
    const res = await pending;
    expect(res.ok).toBe(true);

    const after = db.getMemoryExtractionCursor('bot-slow');
    expect(after.lastDreamAtMs).toBe(before.lastDreamAtMs);
    expect(after.itemsSinceDream).toBe(3);
    expect(after.lastError).toBeTruthy();
  });

  it('control: a real reply still commits the dream cursor', async () => {
    const { db, cleanup } = makeTempDb(['bot-ok']);
    cleanups.push(cleanup);
    seedItems(db, 'bot-ok');
    const ctrl = new MemoryExtractionController({
      db,
      bus: new EventBus(db),
      memoryEngine: new HybridMemoryEngine(db),
      isDemoLlmMode: () => false,
      getVaultPlaintexts: () => [],
      streamMemoryLlmFn: async () => JSON.stringify({ operations: [] }),
    });
    await ctrl.runDreamConsolidation({ agentId: 'bot-ok', force: true });
    const after = db.getMemoryExtractionCursor('bot-ok');
    expect(after.lastDreamAtMs).toBeGreaterThan(0);
    expect(after.itemsSinceDream).toBe(0);
    expect(after.lastError).toBeNull();
  });
});
