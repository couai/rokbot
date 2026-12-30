import { describe, expect, it } from 'vitest';
import { computeNextCronRunMs, isValidCron } from '../src/kernel/scheduler/cron.js';

/** Zero-dependency deterministic Mulberry32 PRNG for reproducible property tests. */
function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

const DOW_MAP: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function partsInZone(tsMs: number, timeZone: string) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    weekday: 'short',
    timeZone,
  });
  const map: Record<string, string> = {};
  for (const p of fmt.formatToParts(new Date(tsMs))) map[p.type] = p.value;
  const rawHour = Number(map.hour ?? 0);
  return {
    minute: Number(map.minute ?? 0),
    hour: rawHour === 24 ? 0 : rawHour,
    day: Number(map.day ?? 1),
    month: Number(map.month ?? 1),
    dow: DOW_MAP[map.weekday ?? ''] ?? 0,
  };
}

function referenceNextMinuteOracle(
  match: (p: { minute: number; hour: number; day: number; month: number; dow: number }) => boolean,
  fromMs: number,
  timeZone: string,
  maxMinutes = 4 * 24 * 60,
): number | null {
  let t = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
  for (let i = 0; i < maxMinutes; i += 1) {
    if (match(partsInZone(t, timeZone))) return t;
    t += 60_000;
  }
  return null;
}

describe('cron scheduler property-based tests (Issue #668)', () => {
  it('satisfies strict monotonicity, minute alignment, and AND (dom && dow) matching on 600 random 5-field expressions', () => {
    const rng = makeRng(0x668c0de);
    const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    let nonNullCount = 0;

    for (let i = 0; i < 600; i += 1) {
      const m = randInt(rng, 0, 59);
      const h = randInt(rng, 0, 23);
      const dom = randInt(rng, 1, 31);
      const mon = randInt(rng, 1, 12);
      const dow = randInt(rng, 0, 6);
      const useDom = rng() < 0.5;
      const useDow = rng() < 0.5;
      const useMon = rng() < 0.5;
      const expr = `${m} ${h} ${useDom ? dom : '*'} ${useMon ? mon : '*'} ${useDow ? dow : '*'}`;

      expect(isValidCron(expr), `expected valid cron: ${expr}`).toBe(true);
      const from = baseMs + randInt(rng, 0, 365 * 24 * 60) * 60_000 + randInt(rng, 0, 59_999);
      const a = computeNextCronRunMs(expr, from, 'UTC');
      if (a === null) continue;
      nonNullCount += 1;

      // Strict monotonicity + exact minute boundary
      expect(a).toBeGreaterThan(from);
      expect(a % 60_000).toBe(0);

      // Returned UTC timestamp satisfies every field (AND semantics for dom/dow)
      const p = partsInZone(a, 'UTC');
      expect(p.minute).toBe(m);
      expect(p.hour).toBe(h);
      if (useDom) expect(p.day).toBe(dom);
      if (useMon) expect(p.month).toBe(mon);
      if (useDow) expect(p.dow).toBe(dow);

      // Calling again from `a` yields a strictly later timestamp (when within 366d window)
      const b = computeNextCronRunMs(expr, a, 'UTC');
      if (b !== null) {
        expect(b).toBeGreaterThan(a);
        expect(b % 60_000).toBe(0);
      }
    }

    expect(nonNullCount).toBeGreaterThan(300);
  });

  it('satisfies exact step and hour-wrap invariants for all */step * * * * (step 1..59)', () => {
    const startMs = Date.UTC(2026, 2, 10, 0, 0, 0);
    for (let step = 1; step <= 59; step += 1) {
      const expr = `*/${step} * * * *`;
      expect(isValidCron(expr)).toBe(true);

      const runs: number[] = [];
      let cursor = startMs;
      for (let k = 0; k < 10; k += 1) {
        const next = computeNextCronRunMs(expr, cursor, 'UTC');
        expect(next).not.toBeNull();
        expect(next!).toBeGreaterThan(cursor);
        runs.push(next!);
        cursor = next!;
      }

      for (let k = 0; k < runs.length; k += 1) {
        const p = partsInZone(runs[k]!, 'UTC');
        expect(p.minute % step).toBe(0);
        if (k > 0) {
          const prev = partsInZone(runs[k - 1]!, 'UTC');
          if (prev.minute + step <= 59) {
            expect(p.minute).toBe(prev.minute + step);
            expect(runs[k]! - runs[k - 1]!).toBe(step * 60_000);
          } else {
            expect(p.minute).toBe(0);
            expect(runs[k]! - runs[k - 1]!).toBe((60 - prev.minute) * 60_000);
          }
          // Exact constant interval whenever step divides 60
          if (60 % step === 0) {
            expect(runs[k]! - runs[k - 1]!).toBe(step * 60_000);
          }
        }
      }
    }
  });

  it('matches minute-by-minute oracle across DST transitions in 5 timezones', () => {
    const zones = ['UTC', 'America/New_York', 'Europe/London', 'Asia/Shanghai', 'Australia/Sydney'];
    // Windows covering spring-forward and fall-back transitions across hemispheres
    const anchorTimestamps = [
      Date.UTC(2026, 2, 8, 5, 30, 0),  // US DST spring-forward
      Date.UTC(2026, 2, 29, 0, 30, 0), // EU DST spring-forward
      Date.UTC(2026, 3, 4, 15, 0, 0),  // AU DST fall-back
      Date.UTC(2026, 9, 3, 15, 0, 0),  // AU DST spring-forward
      Date.UTC(2026, 10, 1, 5, 0, 0),  // US DST fall-back
    ];
    const rng = makeRng(0xd572026);

    for (const tz of zones) {
      for (const anchor of anchorTimestamps) {
        for (let trial = 0; trial < 4; trial += 1) {
          const m = randInt(rng, 0, 59);
          const h = randInt(rng, 0, 23);
          const expr = `${m} ${h} * * *`;
          const from = anchor + randInt(rng, 0, 6 * 60) * 60_000;
          const actual = computeNextCronRunMs(expr, from, tz);
          const expected = referenceNextMinuteOracle(
            (p) => p.minute === m && p.hour === h,
            from,
            tz,
          );
          expect(actual, `mismatch for "${expr}" in ${tz} from ${new Date(from).toISOString()}`).toBe(expected);
        }
      }
    }
  });

  it('mutation check: a >= boundary scanner fails the strict-monotonicity invariant', () => {
    const buggyNextMinute = (fromMs: number) => Math.floor(fromMs / 60_000) * 60_000;
    const exactBoundary = Date.UTC(2026, 5, 1, 9, 0, 0);

    const isStrictlyMonotonic = (nextMs: number, fromMs: number) => nextMs > fromMs;
    expect(isStrictlyMonotonic(computeNextCronRunMs('0 9 * * *', exactBoundary, 'UTC')!, exactBoundary)).toBe(true);
    expect(isStrictlyMonotonic(buggyNextMinute(exactBoundary), exactBoundary)).toBe(false);
  });
});
