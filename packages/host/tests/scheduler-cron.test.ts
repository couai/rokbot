import { describe, expect, it } from 'vitest';
import { computeNextCronRunMs, isValidCron } from '../src/kernel/scheduler.js';

const DOW_MAP: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function referenceNextCronRunMs(expr: string, fromMs: number, timeZone?: string | null): number | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const parse = (field: string, min: number, max: number, norm7 = false): Set<number> | null => {
    const out = new Set<number>();
    for (const part of field.split(',')) {
      const t = part.trim();
      if (!t) return null;
      const [rp, sp] = t.split('/');
      if (sp !== undefined && sp.trim() === '') return null;
      const step = sp !== undefined ? Number(sp) : 1;
      if (!Number.isInteger(step) || step <= 0) return null;
      let start = min;
      let end = max;
      if (rp !== '*') {
        if (rp!.includes('-')) {
          const [a, b] = rp!.split('-').map(Number);
          if (!Number.isInteger(a) || !Number.isInteger(b) || a! < min || b! > max || a! > b!) return null;
          start = a!;
          end = b!;
        } else {
          const n = Number(rp);
          if (!Number.isInteger(n) || n < min || n > max) return null;
          start = n;
          end = sp !== undefined ? max : n;
        }
      }
      for (let v = start; v <= end; v += step) out.add(norm7 && v === 7 ? 0 : v);
    }
    return out.size > 0 ? out : null;
  };
  const mins = parse(fields[0]!, 0, 59);
  const hours = parse(fields[1]!, 0, 23);
  const dom = parse(fields[2]!, 1, 31);
  const months = parse(fields[3]!, 1, 12);
  const dow = parse(fields[4]!, 0, 7, true);
  if (!mins || !hours || !dom || !months || !dow) return null;

  const tz = typeof timeZone === 'string' && timeZone.trim() ? timeZone.trim() : '';
  const fmt = new Intl.DateTimeFormat('en-US', {
    ...(tz && tz.toUpperCase() !== 'UTC' ? { timeZone: tz } : { timeZone: 'UTC' }),
    hourCycle: 'h23',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    weekday: 'short',
  });
  let t = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
  const limit = t + 4 * 24 * 60 * 60_000;
  while (t <= limit) {
    const parts = fmt.formatToParts(new Date(t));
    const map: Record<string, string> = {};
    for (const p of parts) map[p.type] = p.value;
    const rawHour = Number(map.hour ?? 0);
    const minute = Number(map.minute ?? 0);
    const hour = rawHour === 24 ? 0 : rawHour;
    const day = Number(map.day ?? 1);
    const month = Number(map.month ?? 1);
    const dowValue = DOW_MAP[map.weekday ?? ''] ?? 0;
    if (mins.has(minute) && hours.has(hour) && dom.has(day) && months.has(month) && dow.has(dowValue)) {
      return t;
    }
    t += 60_000;
  }
  return null;
}

describe('scheduler cron weekday 7 support', () => {
  it('accepts dow=7 and ranges/lists containing 7', () => {
    expect(isValidCron('0 4 * * 7')).toBe(true);
    expect(isValidCron('0 4 * * 5-7')).toBe(true);
    expect(isValidCron('0 4 * * */7')).toBe(true);
    expect(isValidCron('0 4 * * 8')).toBe(false);
    expect(isValidCron('0 4 * * 1-8')).toBe(false);
  });

  it('computes dow=7 identically to dow=0', () => {
    const base = Date.UTC(2026, 0, 1, 0, 0, 0);
    for (const tz of ['UTC', 'Asia/Shanghai', 'America/New_York']) {
      const next7 = computeNextCronRunMs('0 4 * * 7', base, tz);
      const next0 = computeNextCronRunMs('0 4 * * 0', base, tz);
      expect(next7).not.toBeNull();
      expect(next7).toBe(next0);
      expect(new Date(next7!).getTime()).toBeGreaterThan(base);
    }
  });

  it('maps 5-7 to Fri/Sat/Sun and */7 to Sunday', () => {
    const base = Date.UTC(2026, 0, 1, 0, 0, 0);
    expect(computeNextCronRunMs('0 4 * * 5-7', base, 'UTC')).toBe(
      computeNextCronRunMs('0 4 * * 0,5,6', base, 'UTC'),
    );
    expect(computeNextCronRunMs('0 4 * * */7', base, 'UTC')).toBe(
      computeNextCronRunMs('0 4 * * 0', base, 'UTC'),
    );
  });
});

describe('scheduler cron 366-day scan window', () => {
  it('finds yearly schedules beyond the old 32-day window', () => {
    const jan1 = Date.UTC(2026, 0, 1, 0, 0, 0);
    const next = computeNextCronRunMs('0 20 28 12 *', jan1, 'UTC');
    expect(next).toBe(Date.UTC(2026, 11, 28, 20, 0, 0));

    const dec29 = Date.UTC(2026, 11, 29, 0, 0, 0);
    const nextYear = computeNextCronRunMs('0 20 28 12 *', dec29, 'UTC');
    expect(nextYear).toBe(Date.UTC(2027, 11, 28, 20, 0, 0));
  });

  it('handles leap day within the window', () => {
    const feb1 = Date.UTC(2024, 1, 1, 0, 0, 0);
    expect(computeNextCronRunMs('0 0 29 2 *', feb1, 'UTC')).toBe(Date.UTC(2024, 1, 29, 0, 0, 0));
  });

  it('computes 364-day lookahead quickly in all target time zones', () => {
    const dec29 = Date.UTC(2026, 11, 29, 0, 0, 0);
    for (const tz of ['UTC', 'Asia/Shanghai', 'America/New_York']) {
      // Warm up Intl/JIT once, then measure the best of a few runs.
      computeNextCronRunMs('0 20 28 12 *', dec29, tz);
      let best = Number.POSITIVE_INFINITY;
      let next: number | null = null;
      for (let i = 0; i < 3; i += 1) {
        const started = performance.now();
        next = computeNextCronRunMs('0 20 28 12 *', dec29, tz);
        best = Math.min(best, performance.now() - started);
      }
      expect(next).not.toBeNull();
      expect(best).toBeLessThan(5);
    }
  });
});

describe('scheduler cron DST correctness', () => {
  it('matches minute-by-minute reference across time zones and DST transitions', () => {
    const cases: Array<{ tz: string; from: number; cron: string }> = [
      // America/New_York spring forward: 2026-03-08 02:00 -> 03:00
      { tz: 'America/New_York', from: Date.UTC(2026, 2, 7, 0, 0, 0), cron: '30 2 * * *' },
      { tz: 'America/New_York', from: Date.UTC(2026, 2, 7, 0, 0, 0), cron: '0 2 * * *' },
      { tz: 'America/New_York', from: Date.UTC(2026, 2, 7, 0, 0, 0), cron: '*/15 * * * *' },
      { tz: 'America/New_York', from: Date.UTC(2026, 2, 7, 6, 30, 0), cron: '30 1 * * *' },
      // America/New_York fall back: 2026-11-01 02:00 -> 01:00
      { tz: 'America/New_York', from: Date.UTC(2026, 10, 1, 0, 0, 0), cron: '30 1 * * *' },
      { tz: 'America/New_York', from: Date.UTC(2026, 10, 1, 4, 0, 0), cron: '0 1 * * *' },
      { tz: 'America/New_York', from: Date.UTC(2026, 10, 1, 4, 0, 0), cron: '0 2 * * *' },
      { tz: 'America/New_York', from: Date.UTC(2026, 10, 1, 0, 0, 0), cron: '*/30 * * * *' },
      { tz: 'Asia/Shanghai', from: Date.UTC(2026, 0, 1, 0, 0, 0), cron: '0 9 * * 1-5' },
      { tz: 'UTC', from: Date.UTC(2026, 11, 31, 23, 59, 0), cron: '0 0 1 1 *' },
    ];
    for (const c of cases) {
      expect(computeNextCronRunMs(c.cron, c.from, c.tz)).toBe(
        referenceNextCronRunMs(c.cron, c.from, c.tz),
      );
    }
  });
});
