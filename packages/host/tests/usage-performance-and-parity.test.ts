import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostDatabase } from '../src/storage/db.js';
import {
  buildUsageOverview,
  buildUsageReport,
  effectiveGenerationMs,
  effectiveOutputTokens,
  summarizeCounts,
  type UsagePriceResolver,
} from '../src/storage/usage.js';

const tmpDirs: string[] = [];
const openDbs: HostDatabase[] = [];

function makeDb(prefix = 'usage-perf-'): HostDatabase {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  const db = new HostDatabase(dir);
  openDbs.push(db);
  return db;
}

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // ignore double close
    }
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function insertEvent(
  db: HostDatabase,
  row: {
    id: string;
    userId?: string;
    agentId?: string;
    providerId?: string;
    profileId?: string;
    model: string;
    kind?: string;
    status?: string;
    input?: number;
    output?: number;
    cached?: number;
    reasoning?: number;
    latencyMs?: number | null;
    ttftMs?: number | null;
    generationMs?: number | null;
    costUsd?: number | null;
    createdAtMs: number;
  },
): void {
  db.db
    .prepare(
      `INSERT INTO token_usage_events
       (id, user_id, agent_id, provider_id, profile_id, model, kind, status, input_tokens, output_tokens,
        cached_tokens, reasoning_tokens, latency_ms, ttft_ms, generation_ms, cost_usd, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.userId ?? 'u1',
      row.agentId ?? 'agent-1',
      row.providerId ?? 'prov-1',
      row.profileId ?? 'prof-1',
      row.model,
      row.kind ?? 'chat',
      row.status ?? 'ok',
      row.input ?? 0,
      row.output ?? 0,
      row.cached ?? 0,
      row.reasoning ?? 0,
      row.latencyMs ?? null,
      row.ttftMs ?? null,
      row.generationMs ?? null,
      row.costUsd ?? null,
      row.createdAtMs,
    );
}

function insertLedger(
  db: HostDatabase,
  row: {
    id: string;
    userId?: string;
    agentId?: string;
    providerId?: string;
    profileId?: string;
    model: string;
    kind?: string;
    status?: string;
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    reasoning?: number;
    ttftMs?: number | null;
    generationMs?: number | null;
    createdAtMs: number;
  },
): void {
  db.db
    .prepare(
      `INSERT INTO usage_ledger
       (id, user_id, agent_id, provider_id, profile_id, model, kind, status, input_tokens, output_tokens,
        cache_read_tokens, cache_write_tokens, reasoning_tokens, ttft_ms, generation_ms, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.userId ?? 'u1',
      row.agentId ?? 'agent-1',
      row.providerId ?? 'prov-1',
      row.profileId ?? 'prof-1',
      row.model,
      row.kind ?? 'chat',
      row.status ?? 'ok',
      row.input ?? 0,
      row.output ?? 0,
      row.cacheRead ?? 0,
      row.cacheWrite ?? 0,
      row.reasoning ?? 0,
      row.ttftMs ?? null,
      row.generationMs ?? null,
      row.createdAtMs,
    );
}

function report(
  db: HostDatabase,
  overrides: Partial<Parameters<typeof buildUsageReport>[3]> = {},
) {
  return buildUsageReport(db, 'u1', 'admin', {
    timeZone: 'UTC',
    range: '7d',
    scope: 'all',
    filters: {},
    offset: 0,
    limit: 100,
    ...overrides,
  });
}

describe('usage performance and parity', () => {
  it('reports TTFT tails with the existing P50 rank and no invented cache coverage', () => {
    const db = makeDb();
    const now = Date.now();
    for (let i = 0; i < 100; i++) {
      insertEvent(db, { id: `sample-${i}`, model: 'test', createdAtMs: now - i, ttftMs: i, input: 1 });
    }
    insertLedger(db, { id: 'old', model: 'test', createdAtMs: now - 200, input: 900, cacheRead: 800 });
    insertEvent(db, { id: 'invalid', model: 'test', createdAtMs: now - 300, ttftMs: -1 });
    insertEvent(db, { id: 'prior', model: 'test', createdAtMs: now - 8 * 86_400_000, ttftMs: 50 });
    const result = report(db, { limit: 1 });
    expect(result.totals).toMatchObject({
      requests: 102, ttftRecorded: 100, ttftCoverage: 100 / 102,
      p50TtftMs: 50, p90TtftMs: 90, p95TtftMs: 95, p99TtftMs: 99,
      cacheHitRate: 0.8, uncachedInputTokens: 200, cacheReportingCoverage: null,
    });
    expect(result.previousTotals?.p95TtftMs).toBe(50);
    expect(result.changes?.p95TtftMs).toBe(0.9);
    expect(result.dimensions.model[0]).toMatchObject({ ttftCoverage: 100 / 102, p95TtftMs: null });
  });

  it('distinguishes no traffic from missing TTFT, and clamps negative cache residuals', () => {
    const db = makeDb();
    expect(report(db).totals).toMatchObject({ ttftCoverage: null, cacheHitRate: null, p99TtftMs: null });
    insertEvent(db, { id: 'missing', model: 'test', createdAtMs: Date.now(), input: 2, cached: 3 });
    expect(report(db).totals).toMatchObject({
      ttftCoverage: 0, p90TtftMs: null, p95TtftMs: null, p99TtftMs: null,
      uncachedInputTokens: 0, cacheHitRate: 1, cacheReportingCoverage: null,
    });
  });

  it('merges token_usage_events with usage_ledger by id and keeps ledger-only rows sorted', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-15T12:00:00Z'));
    const db = makeDb();
    const sameMs = Date.parse('2026-01-15T10:00:00Z');

    insertLedger(db, {
      id: 'shared',
      model: 'model-a',
      providerId: 'prov',
      profileId: 'prof',
      input: 100,
      output: 50,
      cacheRead: 10,
      cacheWrite: 5,
      ttftMs: 120,
      generationMs: 300,
      createdAtMs: sameMs,
    });
    insertEvent(db, {
      id: 'shared',
      model: 'model-a',
      providerId: 'prov',
      profileId: 'prof',
      input: 100,
      output: 50,
      cached: 10,
      reasoning: 7,
      latencyMs: 250,
      ttftMs: null,
      generationMs: null,
      costUsd: 0.42,
      createdAtMs: sameMs,
    });
    insertLedger(db, {
      id: 'ledger-only',
      model: 'model-b',
      providerId: 'prov',
      profileId: 'prof',
      input: 30,
      output: 20,
      ttftMs: 50,
      createdAtMs: sameMs + 3_600_000,
    });

    const price: UsagePriceResolver = (model) =>
      model === 'model-b' ? { input: 2, output: 4 } : { input: 1, output: 2 };
    const res = report(db, { resolvePrice: price });

    expect(res.totals.requests).toBe(2);
    expect(res.totals.input).toBe(130);
    expect(res.totals.output).toBe(70);
    expect(res.totals.total).toBe(200);
    expect(res.totals.cost).toBeCloseTo(0.42 + (30 * 2 + 20 * 4) / 1_000_000, 12);
    expect(res.totals.costRecorded).toBe(2);
    expect(res.totals.durationRecorded).toBe(1);
    expect(res.totals.avgDurationMs).toBe(250);
    expect(res.totals.ttftRecorded).toBe(2);
    expect(res.totals.avgTtftMs).toBe(85);

    expect(res.items.map((i) => i.id)).toEqual(['ledger-only', 'shared']);
    const shared = res.items.find((i) => i.id === 'shared')!;
    expect(shared.durationMs).toBe(250);
    expect(shared.cost).toBe(0.42);
    expect(shared.reasoning).toBe(7);
    expect(res.items[0]?.cost).toBeCloseTo((30 * 2 + 20 * 4) / 1_000_000, 12);
  });

  it('caches pricing lookups per unique (provider, profile, model) within a single report call', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-15T12:00:00Z'));
    const db = makeDb();
    const base = Date.parse('2026-01-15T08:00:00Z');

    for (let i = 0; i < 20; i++) {
      insertEvent(db, {
        id: `x-${i}`,
        model: 'model-x',
        providerId: 'prov-1',
        profileId: 'prof-1',
        input: 10,
        output: 5,
        costUsd: null,
        createdAtMs: base + i * 1000,
      });
    }
    for (let i = 0; i < 10; i++) {
      insertEvent(db, {
        id: `y-${i}`,
        model: 'model-y',
        providerId: 'prov-1',
        profileId: 'prof-2',
        input: 20,
        output: 10,
        costUsd: null,
        createdAtMs: base + i * 1000,
      });
    }
    for (let i = 0; i < 5; i++) {
      insertEvent(db, {
        id: `z-${i}`,
        model: 'model-z',
        providerId: 'prov-2',
        profileId: 'prof-3',
        input: 20,
        output: 10,
        costUsd: 0.1,
        createdAtMs: base + i * 1000,
      });
    }

    const resolvePrice = vi.fn<UsagePriceResolver>(() => ({ input: 1, output: 2 }));
    const first = report(db, { resolvePrice });
    expect(first.totals.requests).toBe(35);
    expect(resolvePrice).toHaveBeenCalledTimes(2);

    report(db, { resolvePrice });
    expect(resolvePrice).toHaveBeenCalledTimes(4);
  });

  it('does not resolve pricing when token_usage_events already has a finite cost_usd', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-15T12:00:00Z'));
    const db = makeDb();
    const at = Date.parse('2026-01-15T09:00:00Z');

    insertLedger(db, { id: 'priced', model: 'm1', createdAtMs: at, ttftMs: 11, generationMs: 99 });
    insertEvent(db, {
      id: 'priced',
      model: 'm1',
      input: 100,
      output: 100,
      costUsd: 1.23,
      latencyMs: 150,
      createdAtMs: at,
    });
    insertLedger(db, { id: 'free', model: 'm2', createdAtMs: at + 1000 });
    insertEvent(db, {
      id: 'free',
      model: 'm2',
      input: 5,
      output: 5,
      costUsd: 0,
      latencyMs: 10,
      createdAtMs: at + 1000,
    });

    const resolvePrice = vi.fn<UsagePriceResolver>(() => ({ input: 10, output: 20 }));
    const res = report(db, { resolvePrice });
    expect(resolvePrice).not.toHaveBeenCalled();
    expect(res.totals.requests).toBe(2);
    expect(res.totals.cost).toBeCloseTo(1.23, 12);
    expect(res.totals.costRecorded).toBe(2);
    expect(res.items.find((i) => i.id === 'priced')?.cost).toBe(1.23);
    expect(res.items.find((i) => i.id === 'free')?.cost).toBe(0);
  });

  it('keeps report and overview semantics across ranges, buckets, series, dimensions and changes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-15T12:00:00Z'));
    const db = makeDb();

    const rows = [
      { id: 'mid', model: 'alpha', input: 100, output: 100, cost: 1, latency: 100, ttft: 10, gen: 100, at: '2026-01-15T02:00:00Z' },
      { id: 'ny', model: 'beta', input: 50, output: 50, cost: 0.25, latency: 200, ttft: 20, gen: 200, at: '2026-01-15T06:00:00Z' },
      { id: 'week', model: 'alpha', input: 40, output: 60, cost: 0.5, latency: 300, ttft: 30, gen: 300, at: '2026-01-10T12:00:00Z' },
      { id: 'prev', model: 'gamma', input: 10, output: 10, cost: 0.1, latency: 400, ttft: 40, gen: 400, at: '2026-01-05T12:00:00Z' },
      { id: 'old', model: 'delta', input: 5, output: 5, cost: 0.05, latency: 500, ttft: 50, gen: 500, at: '2025-11-20T12:00:00Z' },
      { id: 'shanghai-early', model: 'epsilon', input: 10, output: 10, cost: 0.01, latency: 50, ttft: 5, gen: 50, at: '2026-01-14T18:00:00Z' },
    ];
    for (const r of rows) {
      insertEvent(db, {
        id: r.id,
        model: r.model,
        input: r.input,
        output: r.output,
        costUsd: r.cost,
        latencyMs: r.latency,
        ttftMs: r.ttft,
        generationMs: r.gen,
        createdAtMs: Date.parse(r.at),
      });
    }

    const today = report(db, { range: 'today' });
    expect(today.range.unit).toBe('hour');
    expect(today.range.from).toBe('2026-01-15');
    expect(today.buckets).toHaveLength(24);
    expect(today.buckets[0]?.start).toBe('2026-01-15T00');
    expect(today.buckets[23]?.start).toBe('2026-01-15T23');
    expect(today.totals.requests).toBe(2);
    expect(today.buckets.find((b) => b.start === '2026-01-15T02')?.requests).toBe(1);
    expect(today.buckets.find((b) => b.start === '2026-01-15T06')?.requests).toBe(1);

    const week = report(db, { range: '7d' });
    expect(week.range.unit).toBe('day');
    expect(week.range.days).toBe(7);
    expect(week.range.from).toBe('2026-01-09');
    expect(week.totals.requests).toBe(4);
    expect(week.totals.total).toBe(420);
    expect(week.previousTotals?.requests).toBe(1);
    expect(week.changes?.requests).toBe(3);
    expect(week.buckets).toHaveLength(7);
    expect(week.buckets[0]?.start).toBe('2026-01-09');
    expect(week.buckets[6]?.start).toBe('2026-01-15');
    expect(week.series).toEqual(['alpha', 'beta', 'epsilon']);
    expect(week.dimensions.model.map((d) => d.key)).toEqual(['alpha', 'beta', 'epsilon']);
    expect(week.dimensions.model[0]?.total).toBe(300);
    expect(week.dimensions.model[0]?.share).toBeCloseTo(300 / 420, 12);
    const weekBucket = week.buckets.find((b) => b.start === '2026-01-15')!;
    expect(weekBucket.models).toEqual([
      { model: 'alpha', total: 200 },
      { model: 'beta', total: 100 },
    ]);
    expect(week.buckets.find((b) => b.start === '2026-01-10')?.models).toEqual([
      { model: 'alpha', total: 100 },
    ]);

    const month = report(db, { range: '30d' });
    expect(month.range.unit).toBe('day');
    expect(month.totals.requests).toBe(5);

    const all = report(db, { range: 'all' });
    expect(all.range.unit).toBe('month');
    expect(all.range.days).toBe(365);
    expect(all.range.from).toBe('2026-01-09');
    expect(all.totals.requests).toBe(6);
    expect(all.previousTotals).toBeNull();
    expect(all.changes).toBeNull();
    expect(all.buckets.map((b) => b.start)).toEqual(['2025-11', '2026-01']);
    expect(all.buckets.find((b) => b.start === '2026-01')?.requests).toBe(5);

    const custom = report(db, { range: 'custom', from: '2026-01-10', to: '2026-01-14' });
    expect(custom.range).toMatchObject({
      id: 'custom',
      from: '2026-01-10',
      to: '2026-01-14',
      days: 5,
      unit: 'day',
    });
    expect(custom.totals.requests).toBe(2);
    expect(custom.buckets.map((b) => b.start)).toEqual([
      '2026-01-10',
      '2026-01-11',
      '2026-01-12',
      '2026-01-13',
      '2026-01-14',
    ]);

    const longCustom = report(db, { range: 'custom', from: '2025-06-01', to: '2026-01-14' });
    expect(longCustom.range.unit).toBe('month');
    expect(longCustom.buckets.map((b) => b.start)).toEqual(['2025-11', '2026-01']);

    vi.setSystemTime(new Date('2026-01-15T20:00:00Z'));
    const overview = buildUsageOverview(db, 'u1', 'admin', 'UTC', '7d');
    expect(overview.date).toBe('2026-01-15');
    expect(overview.timeZone).toBe('UTC');
    expect(overview.period).toBe('7d');
    expect(overview.periods.map((p) => p.id)).toEqual(['today', '7d', '30d']);
    expect(overview.periods.map((p) => p.requests)).toEqual([2, 4, 5]);
    expect(overview.requests).toBe(4);
    expect(overview.total).toBe(420);
    expect(overview.periods[0]?.buckets).toHaveLength(24);
    expect(overview.periods[1]?.buckets).toHaveLength(7);
    expect(overview.periods[2]?.buckets).toHaveLength(30);
  });

  it('handles today boundaries across timezones and falls back to UTC for invalid timezones', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-15T12:00:00Z'));
    const db = makeDb();
    const entries = [
      { id: 'utc-early', at: '2026-01-15T02:00:00Z', model: 'm1' },
      { id: 'utc-mid', at: '2026-01-15T06:00:00Z', model: 'm2' },
      { id: 'shanghai-early', at: '2026-01-14T18:00:00Z', model: 'm3' },
      { id: 'older', at: '2026-01-12T12:00:00Z', model: 'm4' },
    ];
    for (const e of entries) {
      insertEvent(db, {
        id: e.id,
        model: e.model,
        input: 10,
        output: 10,
        costUsd: 0.1,
        latencyMs: 100,
        createdAtMs: Date.parse(e.at),
      });
    }

    const utcToday = report(db, { timeZone: 'UTC', range: 'today' });
    expect(utcToday.today).toBe('2026-01-15');
    expect(utcToday.totals.requests).toBe(2);
    expect(utcToday.buckets.find((b) => b.start === '2026-01-15T02')?.requests).toBe(1);
    expect(utcToday.buckets.find((b) => b.start === '2026-01-15T06')?.requests).toBe(1);

    const shToday = report(db, { timeZone: 'Asia/Shanghai', range: 'today' });
    expect(shToday.today).toBe('2026-01-15');
    expect(shToday.totals.requests).toBe(3);
    expect(shToday.buckets.find((b) => b.start === '2026-01-15T02')?.requests).toBe(1);
    expect(shToday.buckets.find((b) => b.start === '2026-01-15T10')?.requests).toBe(1);
    expect(shToday.buckets.find((b) => b.start === '2026-01-15T14')?.requests).toBe(1);

    const nyToday = report(db, { timeZone: 'America/New_York', range: 'today' });
    expect(nyToday.today).toBe('2026-01-15');
    expect(nyToday.totals.requests).toBe(1);
    expect(nyToday.buckets.find((b) => b.start === '2026-01-15T01')?.requests).toBe(1);

    const invalidToday = report(db, { timeZone: 'Not/A_Real_TimeZone', range: 'today' });
    expect(invalidToday.today).toBe('2026-01-15');
    expect(invalidToday.totals.requests).toBe(2);
    expect(invalidToday.buckets.find((b) => b.start === '2026-01-15T02')?.requests).toBe(1);
    expect(invalidToday.buckets.find((b) => b.start === '2026-01-15T06')?.requests).toBe(1);

    const overview = buildUsageOverview(db, 'u1', 'admin', 'Asia/Shanghai', 'today');
    expect(overview.period).toBe('today');
    expect(overview.requests).toBe(3);
  });

  it('normalizes Intl hour 24 to 00 at midnight', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-04T12:00:00Z'));
    const db = makeDb();
    const tz = 'Etc/Hour24Test';
    const OriginalDateTimeFormat = Intl.DateTimeFormat;
    const fakeFormatter = {
      formatToParts: () => [
        { type: 'year', value: '2026' },
        { type: 'month', value: '03' },
        { type: 'day', value: '04' },
        { type: 'hour', value: '24' },
      ],
    } as unknown as Intl.DateTimeFormat;
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(((
      locales?: string | string[],
      options?: Intl.DateTimeFormatOptions,
    ) => {
      if (options?.timeZone === tz) return fakeFormatter as never;
      return new OriginalDateTimeFormat(locales, options);
    }) as unknown as typeof Intl.DateTimeFormat);

    insertEvent(db, {
      id: 'midnight',
      model: 'm1',
      input: 1,
      output: 1,
      costUsd: 0.2,
      createdAtMs: Date.parse('2026-03-04T00:00:00Z'),
    });

    const res = report(db, { timeZone: tz, range: 'today' });
    expect(res.today).toBe('2026-03-04');
    expect(res.totals.requests).toBe(1);
    expect(res.buckets.find((b) => b.requests > 0)?.start).toBe('2026-03-04T00');
    expect(res.buckets.some((b) => b.start.endsWith('T24'))).toBe(false);
  });

  it('creates composite user/created indexes idempotently and uses them for non-admin queries', () => {
    const db = makeDb();
    const indexNames = (table: string) =>
      (db.db.prepare(`PRAGMA index_list(${table})`).all() as Array<{ name: string }>).map((r) => r.name);
    expect(indexNames('token_usage_events')).toContain('idx_token_usage_events_user_created');
    expect(indexNames('usage_ledger')).toContain('idx_usage_user_created');

    db.db.exec('DROP INDEX idx_token_usage_events_user_created; DROP INDEX idx_usage_user_created;');
    db.close();
    openDbs.pop();

    const reopened = new HostDatabase(db.dataDir);
    openDbs.push(reopened);
    const reopenedIndexNames = (table: string) =>
      (reopened.db.prepare(`PRAGMA index_list(${table})`).all() as Array<{ name: string }>).map((r) => r.name);
    expect(reopenedIndexNames('token_usage_events')).toContain('idx_token_usage_events_user_created');
    expect(reopenedIndexNames('usage_ledger')).toContain('idx_usage_user_created');

    const tokenPlan = (
      reopened.db
        .prepare(
          'EXPLAIN QUERY PLAN SELECT * FROM token_usage_events WHERE user_id = ? AND created_at_ms >= ? ORDER BY created_at_ms DESC',
        )
        .all('u1', 0) as Array<{ detail: string }>
    )
      .map((r) => r.detail)
      .join('\n');
    expect(tokenPlan).toContain('idx_token_usage_events_user_created');

    const ledgerPlan = (
      reopened.db
        .prepare(
          'EXPLAIN QUERY PLAN SELECT * FROM usage_ledger WHERE user_id = ? AND created_at_ms >= ? ORDER BY created_at_ms DESC',
        )
        .all('u1', 0) as Array<{ detail: string }>
    )
      .map((r) => r.detail)
      .join('\n');
    expect(ledgerPlan).toContain('idx_usage_user_created');
  });

  it('computes per-request cacheHitRate, ttftMs, generationMs, and token speeds with 1ms clamp guard', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-15T12:00:00Z'));
    const db = makeDb();
    const base = Date.parse('2026-01-15T10:00:00Z');

    insertEvent(db, {
      id: 'streamed',
      model: 'claude-sonnet-4',
      input: 1000,
      cached: 750,
      output: 200,
      latencyMs: 2500,
      ttftMs: 500,
      generationMs: 2000,
      createdAtMs: base + 3000,
    });
    insertEvent(db, {
      id: 'clamped-1ms',
      model: 'gpt-5',
      input: 500,
      cached: 0,
      output: 120,
      latencyMs: 1200,
      ttftMs: 1199,
      generationMs: 1,
      createdAtMs: base + 2000,
    });
    insertEvent(db, {
      id: 'zero-input',
      model: 'gpt-5',
      input: 0,
      cached: 0,
      output: 0,
      latencyMs: null,
      ttftMs: null,
      generationMs: null,
      createdAtMs: base + 1000,
    });

    const res = report(db, { range: '7d' });
    const streamed = res.requests.items.find((i) => i.id === 'streamed')!;
    expect(streamed.ttftMs).toBe(500);
    expect(streamed.generationMs).toBe(2000);
    expect(streamed.cacheHitRate).toBe(0.75);
    expect(streamed.outputTokensPerSec).toBe(100);
    expect(streamed.totalTokensPerSec).toBe(600);

    const clamped = res.requests.items.find((i) => i.id === 'clamped-1ms')!;
    expect(clamped.cacheHitRate).toBe(0);
    expect(clamped.ttftMs).toBe(1199);
    // Uses latencyMs (1200ms) instead of clamped 1ms generationMs
    expect(clamped.outputTokensPerSec).toBe(100);
    expect(clamped.totalTokensPerSec).toBe(516.7);

    const zero = res.requests.items.find((i) => i.id === 'zero-input')!;
    expect(zero.cacheHitRate).toBeNull();
    expect(zero.ttftMs).toBeNull();
    expect(zero.outputTokensPerSec).toBeNull();
    expect(zero.totalTokensPerSec).toBeNull();

    // Ensure totals agree with per-request effectiveGenerationMs guard
    const single = report(db, { range: '7d', filters: { model: 'gpt-5' } });
    expect(single.totals.outputTokensPerSec).toBe(100);
  });

  it('enforces lower-bound floor on effectiveGenerationMs and deducts reasoning tokens', () => {
    // 1ms / 5ms / 10ms clamped or single-batch visible text -> fall back to latencyMs
    expect(effectiveGenerationMs({ generationMs: 1, latencyMs: 1200 })).toBe(1200);
    expect(effectiveGenerationMs({ generationMs: 5, latencyMs: 5051 })).toBe(5051);
    expect(effectiveGenerationMs({ generationMs: 10, latencyMs: 5051 })).toBe(5051);

    // 50ms boundary: valid when latencyMs <= 1000 (0.05 * 1000 = 50), invalid when latencyMs is large
    expect(effectiveGenerationMs({ generationMs: 49, latencyMs: 100 })).toBe(100);
    expect(effectiveGenerationMs({ generationMs: 50, latencyMs: 100 })).toBe(50);
    expect(effectiveGenerationMs({ generationMs: 50, latencyMs: 1000 })).toBe(50);
    expect(effectiveGenerationMs({ generationMs: 50, latencyMs: 2000 })).toBe(2000);
    expect(effectiveGenerationMs({ generationMs: 100, latencyMs: 2000 })).toBe(100);

    // Missing or zero latencyMs: short generationMs (< 50ms) becomes null instead of fake speed
    expect(effectiveGenerationMs({ generationMs: 1, latencyMs: null })).toBeNull();
    expect(effectiveGenerationMs({ generationMs: 5, latencyMs: null })).toBeNull();
    expect(effectiveGenerationMs({ generationMs: 5, latencyMs: 0 })).toBeNull();
    expect(effectiveGenerationMs({ generationMs: 50, latencyMs: null })).toBe(50);
    expect(effectiveGenerationMs({ generationMs: null, latencyMs: 1500 })).toBe(1500);
    expect(effectiveGenerationMs({ generationMs: null, latencyMs: 0 })).toBeNull();
    expect(effectiveGenerationMs({ generationMs: null, latencyMs: null })).toBeNull();

    // Normal streaming generationMs
    expect(effectiveGenerationMs({ generationMs: 2000, latencyMs: 2500 })).toBe(2000);

    // Reasoning deduction clamped at >= 0
    expect(effectiveOutputTokens({ output: 1065, reasoning: 943 })).toBe(122);
    expect(effectiveOutputTokens({ output: 500, reasoning: 500 })).toBe(0);
    expect(effectiveOutputTokens({ output: 100, reasoning: 200 })).toBe(0);
  });

  it('aggregates summarizeCounts and per-request token speeds consistently with effectiveGenerationMs and reasoning deduction', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-15T12:00:00Z'));
    const db = makeDb();
    const base = Date.parse('2026-01-15T10:00:00Z');

    // Buffered-reasoning pattern (auto/deepseek-v4.1-flash): 5041ms TTFT, 10ms gen, 1065 out (943 reasoning)
    insertEvent(db, {
      id: 'buffered-reasoning',
      model: 'auto/deepseek-v4.1-flash',
      input: 2000,
      output: 1065,
      reasoning: 943,
      latencyMs: 5051,
      ttftMs: 5041,
      generationMs: 10,
      createdAtMs: base + 4000,
    });
    // Pure reasoning output (no visible text)
    insertEvent(db, {
      id: 'only-reasoning',
      model: 'auto/deepseek-v4.1-flash',
      input: 1000,
      output: 500,
      reasoning: 500,
      latencyMs: 2000,
      ttftMs: 1995,
      generationMs: 5,
      createdAtMs: base + 3000,
    });
    // Untimed short generationMs with null latencyMs -> excluded from speed numerator & denominator
    insertEvent(db, {
      id: 'untimed-short',
      model: 'auto/deepseek-v4.1-flash',
      input: 5000,
      output: 400,
      reasoning: 0,
      latencyMs: null,
      ttftMs: null,
      generationMs: 5,
      createdAtMs: base + 2000,
    });

    const res = report(db, { range: '7d' });
    const buffered = res.requests.items.find((i) => i.id === 'buffered-reasoning')!;
    // Visible output = 1065 - 943 = 122; effectiveGenMs = 5051ms -> 122 / 5.051 = 24.2 tok/s
    expect(buffered.outputTokensPerSec).toBe(24.2);
    expect(buffered.totalTokensPerSec).toBe(Math.round(((2000 + 1065) / 5.051) * 10) / 10);

    const onlyReason = res.requests.items.find((i) => i.id === 'only-reasoning')!;
    expect(onlyReason.outputTokensPerSec).toBeNull();
    expect(onlyReason.totalTokensPerSec).toBe(750);

    const untimed = res.requests.items.find((i) => i.id === 'untimed-short')!;
    expect(untimed.outputTokensPerSec).toBeNull();
    expect(untimed.totalTokensPerSec).toBeNull();

    // Aggregated output speed excludes reasoning-only rows (visibleOutput === 0): 122 / 5.051 = 24.2 tok/s
    expect(res.totals.outputTokensPerSec).toBe(Math.round((122 / 5.051) * 10) / 10);
    expect(res.totals.totalTokensPerSec).toBe(Math.round(((3065 + 1500) / 7.051) * 10) / 10);

    // Direct summarizeCounts unit check
    const summary = summarizeCounts([
      {
        input: 1000,
        output: 400,
        cached: 0,
        cacheWrite: 0,
        reasoning: 100,
        status: 'ok',
        latencyMs: 3000,
        ttftMs: 1000,
        generationMs: 2000,
        costUsd: null,
      },
      {
        input: 500,
        output: 300,
        cached: 0,
        cacheWrite: 0,
        reasoning: 200,
        status: 'ok',
        latencyMs: 4000,
        ttftMs: 3995,
        generationMs: 5,
        costUsd: null,
      },
      {
        input: 9999,
        output: 999,
        cached: 0,
        cacheWrite: 0,
        reasoning: 0,
        status: 'ok',
        latencyMs: 0,
        ttftMs: null,
        generationMs: 5,
        costUsd: null,
      },
    ]);
    // Timed visible output = (400-100) + (300-200) = 400; timed genMs = 2000 + 4000 = 6000ms -> 66.7 tok/s
    expect(summary.outputTokensPerSec).toBe(66.7);
    // Timed total = (1000+400) + (500+300) = 2200; 2200 / 6.0s = 366.7 tok/s
    expect(summary.totalTokensPerSec).toBe(366.7);
  });
});
