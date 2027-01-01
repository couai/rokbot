function parseCronField(field: string, min: number, max: number, normalizeSevenToZero = false): Set<number> | null {
  const out = new Set<number>();
  for (const part of field.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) return null;
    const [rangePart, stepPart] = trimmed.split('/');
    if (stepPart !== undefined && stepPart.trim() === '') return null;
    const step = stepPart !== undefined ? Number(stepPart) : 1;
    if (!Number.isInteger(step) || step <= 0) return null;

    let start = min;
    let end = max;
    if (rangePart !== '*') {
      if (rangePart!.includes('-')) {
        const bounds = rangePart!.split('-');
        if (bounds.length !== 2 || bounds[0]!.trim() === '' || bounds[1]!.trim() === '') return null;
        const [a, b] = bounds.map(Number);
        if (!Number.isInteger(a) || !Number.isInteger(b) || a! < min || b! > max || a! > b!) return null;
        start = a!;
        end = b!;
      } else {
        if (rangePart!.trim() === '') return null;
        const n = Number(rangePart);
        if (!Number.isInteger(n) || n < min || n > max) return null;
        start = n;
        end = stepPart !== undefined ? max : n;
      }
    }
    for (let v = start; v <= end; v += step) {
      out.add(normalizeSevenToZero && v === 7 ? 0 : v);
    }
  }
  return out.size > 0 ? out : null;
}

export function isValidCron(expr: string): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  return Boolean(
    parseCronField(fields[0]!, 0, 59) &&
      parseCronField(fields[1]!, 0, 23) &&
      parseCronField(fields[2]!, 1, 31) &&
      parseCronField(fields[3]!, 1, 12) &&
      parseCronField(fields[4]!, 0, 7, true),
  );
}

const DOW_MAP: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

type CronDateParts = { minute: number; hour: number; day: number; month: number; year: number; dow: number };

const cronFormatterCache = new Map<string, Intl.DateTimeFormat>();

function buildCronFormatter(timeZone?: string | null): Intl.DateTimeFormat {
  const tz = typeof timeZone === 'string' && timeZone.trim() ? timeZone.trim() : '';
  const wantUtc = !tz || tz.toUpperCase() === 'UTC';
  const cacheKey = wantUtc ? '__UTC__' : tz;
  const cached = cronFormatterCache.get(cacheKey);
  if (cached) return cached;
  const base: Intl.DateTimeFormatOptions = {
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    weekday: 'short',
  };
  let formatter: Intl.DateTimeFormat;
  if (!wantUtc) {
    try {
      formatter = new Intl.DateTimeFormat('en-US', { ...base, timeZone: tz });
    } catch {
      // fallback to UTC below when an invalid IANA zone is provided
      formatter = new Intl.DateTimeFormat('en-US', { ...base, timeZone: 'UTC' });
    }
  } else {
    formatter = new Intl.DateTimeFormat('en-US', { ...base, timeZone: 'UTC' });
  }
  if (cronFormatterCache.size >= 128) cronFormatterCache.clear();
  cronFormatterCache.set(cacheKey, formatter);
  return formatter;
}

function getDatePartsWithFormatter(tsMs: number, fmt: Intl.DateTimeFormat): CronDateParts {
  const parts = fmt.formatToParts(new Date(tsMs));
  const map: Record<string, string> = {};
  for (const p of parts) map[p.type] = p.value;
  const rawHour = Number(map.hour ?? 0);
  return {
    minute: Number(map.minute ?? 0),
    hour: rawHour === 24 ? 0 : rawHour,
    day: Number(map.day ?? 1),
    month: Number(map.month ?? 1),
    year: Number(map.year ?? 1970),
    dow: DOW_MAP[map.weekday ?? ''] ?? 0,
  };
}

function getDatePartsInTimeZone(tsMs: number, timeZone?: string | null): CronDateParts {
  return getDatePartsWithFormatter(tsMs, buildCronFormatter(timeZone));
}

/**
 * Returns the epoch ms of the start of the next local calendar day.
 * DST transitions can shift the naive estimate by up to a couple of hours; the
 * estimate is therefore validated and corrected before returning, and on a day
 * whose midnight does not exist the first existing local time is returned.
 */
function nextLocalBoundary(
  tsMs: number,
  p: CronDateParts,
  targetLocal: number,
  fmt: Intl.DateTimeFormat,
): number {
  const tMinute = Math.floor(tsMs / 60_000) * 60_000;
  const currentOffset = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - tMinute;
  let est = targetLocal - currentOffset;

  for (let i = 0; i < 3; i += 1) {
    const pe = getDatePartsWithFormatter(est, fmt);
    const estMinute = Math.floor(est / 60_000) * 60_000;
    const localAsUtc = Date.UTC(pe.year, pe.month - 1, pe.day, pe.hour, pe.minute);
    if (localAsUtc === targetLocal) return est;
    if (localAsUtc > targetLocal) {
      // Landed after the boundary (e.g. spring-forward across midnight).
      const back = localAsUtc - targetLocal;
      const candidate = est - back;
      if (candidate > tsMs) {
        const pc = getDatePartsWithFormatter(candidate, fmt);
        const candidateLocal = Date.UTC(pc.year, pc.month - 1, pc.day, pc.hour, pc.minute);
        if (candidateLocal === targetLocal) return candidate;
      }
      return est;
    }
    const newOffset = localAsUtc - estMinute;
    const nextEst = targetLocal - newOffset;
    if (nextEst === est) return est;
    est = nextEst;
  }
  return est;
}

function nextLocalDayStart(tsMs: number, p: CronDateParts, fmt: Intl.DateTimeFormat): number {
  return nextLocalBoundary(tsMs, p, Date.UTC(p.year, p.month - 1, p.day + 1, 0, 0, 0), fmt);
}

function nextLocalMonthStart(tsMs: number, p: CronDateParts, fmt: Intl.DateTimeFormat): number {
  return nextLocalBoundary(tsMs, p, Date.UTC(p.year, p.month, 1, 0, 0, 0), fmt);
}

const MAX_DAYS_IN_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function hasSchedulableCalendarDate(dom: Set<number>, months: Set<number>): boolean {
  for (const month of months) {
    const maxDay = MAX_DAYS_IN_MONTH[month] ?? 0;
    for (const day of dom) {
      if (day <= maxDay) return true;
    }
  }
  return false;
}

export function computeNextCronRunMs(expr: string, fromMs = Date.now(), timeZone?: string | null): number | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const mins = parseCronField(fields[0]!, 0, 59);
  const hours = parseCronField(fields[1]!, 0, 23);
  const dom = parseCronField(fields[2]!, 1, 31);
  const months = parseCronField(fields[3]!, 1, 12);
  const dow = parseCronField(fields[4]!, 0, 7, true);
  if (!mins || !hours || !dom || !months || !dow) return null;
  if (!hasSchedulableCalendarDate(dom, months)) return null;

  const sortedMinutes = Array.from(mins).sort((a, b) => a - b);
  const fmt = buildCronFormatter(timeZone);

  // Jump-based scan up to 366 days ahead in the configured timeZone
  let t = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
  const limit = t + 366 * 24 * 60 * 60_000;
  while (t <= limit) {
    const p = getDatePartsWithFormatter(t, fmt);
    if (!months.has(p.month)) {
      const nextMonth = nextLocalMonthStart(t, p, fmt);
      t = nextMonth > t ? nextMonth : t + 60_000;
      continue;
    }
    const dayMatches = dom.has(p.day) && dow.has(p.dow);
    if (!dayMatches) {
      const nextDay = nextLocalDayStart(t, p, fmt);
      t = nextDay > t ? nextDay : t + 60_000;
      continue;
    }
    if (!hours.has(p.hour)) {
      const delta = 60 - p.minute;
      t += Math.max(1, delta) * 60_000;
      continue;
    }
    if (mins.has(p.minute)) {
      return t;
    }
    const nextMinute = sortedMinutes.find((m) => m > p.minute);
    const delta = nextMinute !== undefined ? nextMinute - p.minute : 60 - p.minute;
    t += Math.max(1, delta) * 60_000;
  }
  return null;
}
