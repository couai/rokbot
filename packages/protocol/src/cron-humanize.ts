export type CronLanguage = 'zh' | 'en' | string;

export type VisualCronFrequency =
  | 'hourly'
  | 'daily'
  | 'weekdays'
  | 'weekly'
  | 'monthly'
  | 'interval'
  | 'custom';

export interface VisualCronState {
  frequency: VisualCronFrequency;
  hour: number;
  minute: number;
  weekdays: number[];
  dayOfMonth: number;
  intervalUnit: 'minute' | 'hour';
  intervalValue: number;
  customCron: string;
}

const WEEKDAY_ZH = ['日', '一', '二', '三', '四', '五', '六'] as const;
const WEEKDAY_EN_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const WEEKDAY_EN_PLURAL = [
  'Sundays',
  'Mondays',
  'Tuesdays',
  'Wednesdays',
  'Thursdays',
  'Fridays',
  'Saturdays',
] as const;
const WEEKDAY_EN_SHORT_LOOKUP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};
const MONTH_EN_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
const WEEKDAY_DISPLAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

function isChinese(lang: CronLanguage): boolean {
  return typeof lang === 'string' && lang.trim().toLowerCase().startsWith('zh');
}

function pad2(n: number): string {
  return String(Math.max(0, Math.trunc(n))).padStart(2, '0');
}

function parseCronField(field: string, min: number, max: number, normalizeSevenToZero = false): Set<number> | null {
  const out = new Set<number>();
  for (const part of field.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) return null;
    const slashParts = trimmed.split('/');
    if (slashParts.length > 2) return null;
    const rangePart = slashParts[0]!;
    const stepPart = slashParts[1];
    if (stepPart !== undefined && (stepPart.trim() === '' || !Number.isInteger(Number(stepPart)))) return null;
    const step = stepPart !== undefined ? Number(stepPart) : 1;
    if (!Number.isInteger(step) || step <= 0) return null;

    let start = min;
    let end = max;
    if (rangePart !== '*') {
      if (rangePart.includes('-')) {
        const bounds = rangePart.split('-');
        if (bounds.length !== 2 || bounds[0]!.trim() === '' || bounds[1]!.trim() === '') return null;
        const a = Number(bounds[0]);
        const b = Number(bounds[1]);
        if (!Number.isInteger(a) || !Number.isInteger(b) || a < min || b > max || a > b) return null;
        start = a;
        end = b;
      } else {
        if (rangePart.trim() === '') return null;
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

export function normalizeCronMacro(expr: string): string {
  const trimmed = (expr ?? '').trim();
  if (!trimmed) return trimmed;
  if (trimmed.startsWith('@')) {
    const lower = trimmed.toLowerCase().replace(/\s+/g, ' ');
    switch (lower) {
      case '@hourly':
        return '0 * * * *';
      case '@daily':
      case '@midnight':
        return '0 0 * * *';
      case '@weekly':
        return '0 0 * * 0';
      case '@monthly':
        return '0 0 1 * *';
      case '@yearly':
      case '@annually':
        return '0 0 1 1 *';
      default:
        break;
    }
    const everyMatch = /^@every\s+(\d+)\s*([mh])$/.exec(lower);
    if (everyMatch) {
      const n = Number(everyMatch[1]);
      const unit = everyMatch[2];
      if (unit === 'm' && Number.isInteger(n) && n >= 1 && n <= 59) return `*/${n} * * * *`;
      if (unit === 'h' && Number.isInteger(n) && n >= 1 && n <= 23) return `0 */${n} * * *`;
    }
    return trimmed;
  }
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) return trimmed;
  const dow = fields[4]!
    .split(',')
    .map((token) => (token.trim() === '7' ? '0' : token.trim()))
    .join(',');
  return `${fields[0]} ${fields[1]} ${fields[2]} ${fields[3]} ${dow}`;
}

export function isValidCronExpression(expr: string): boolean {
  const normalized = normalizeCronMacro(expr ?? '');
  const fields = normalized.split(/\s+/);
  if (fields.length !== 5) return false;
  return Boolean(
    parseCronField(fields[0]!, 0, 59) &&
      parseCronField(fields[1]!, 0, 23) &&
      parseCronField(fields[2]!, 1, 31) &&
      parseCronField(fields[3]!, 1, 12) &&
      parseCronField(fields[4]!, 0, 7, true),
  );
}

interface ParsedCron {
  minuteRaw: string;
  hourRaw: string;
  domRaw: string;
  monthRaw: string;
  dowRaw: string;
  minutes: number[];
  hours: number[];
  dom: number[];
  months: number[];
  dow: number[];
}

function sortedSet(set: Set<number>): number[] {
  return Array.from(set).sort((a, b) => a - b);
}

function parseCron(expr: string): ParsedCron | null {
  const normalized = normalizeCronMacro(expr ?? '');
  const fields = normalized.split(/\s+/);
  if (fields.length !== 5) return null;
  const minuteSet = parseCronField(fields[0]!, 0, 59);
  const hourSet = parseCronField(fields[1]!, 0, 23);
  const domSet = parseCronField(fields[2]!, 1, 31);
  const monthSet = parseCronField(fields[3]!, 1, 12);
  const dowSet = parseCronField(fields[4]!, 0, 7, true);
  if (!minuteSet || !hourSet || !domSet || !monthSet || !dowSet) return null;
  return {
    minuteRaw: fields[0]!,
    hourRaw: fields[1]!,
    domRaw: fields[2]!,
    monthRaw: fields[3]!,
    dowRaw: fields[4]!,
    minutes: sortedSet(minuteSet),
    hours: sortedSet(hourSet),
    dom: sortedSet(domSet),
    months: sortedSet(monthSet),
    dow: sortedSet(dowSet),
  };
}

function isWildcardField(raw: string): boolean {
  return raw === '*';
}

function isStarStep(raw: string): number | null {
  const m = /^\*\/\s*(\d+)$/.exec(raw);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function isSingleNumber(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  return Number(raw);
}

function isNumberList(raw: string): boolean {
  return /^\d+(,\d+)*$/.test(raw);
}

function isRange(raw: string): [number, number] | null {
  const m = /^(\d+)-(\d+)$/.exec(raw);
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (!Number.isInteger(a) || !Number.isInteger(b) || a > b) return null;
  return [a, b];
}

function sameSet(values: number[], expected: number[]): boolean {
  if (values.length !== expected.length) return false;
  return expected.every((v, i) => values[i] === v);
}

function buildTimes(hours: number[], minutes: number[]): string[] {
  const out: string[] = [];
  for (const h of hours) {
    for (const m of minutes) {
      out.push(`${pad2(h)}:${pad2(m)}`);
    }
  }
  return out;
}

function joinTimesZh(times: string[]): string {
  return times.join('、');
}

function joinTimesEn(times: string[]): string {
  return times.join(', ');
}

function weekdaysZhPrefix(dow: number[]): string {
  const ordered = WEEKDAY_DISPLAY_ORDER.filter((d) => dow.includes(d));
  return `每周${ordered.map((d) => WEEKDAY_ZH[d]).join('、')}`;
}

function weekdaysEnPrefix(dow: number[]): string {
  if (dow.length === 1) return WEEKDAY_EN_PLURAL[dow[0]!]!;
  const ordered = WEEKDAY_DISPLAY_ORDER.filter((d) => dow.includes(d));
  return ordered.map((d) => WEEKDAY_EN_SHORT[d]).join(', ');
}

function describeDayPrefix(parsed: ParsedCron, zh: boolean): string | null {
  const { dom, dow, months } = parsed;
  if (!isWildcardField(parsed.monthRaw)) return null;
  if (isWildcardField(parsed.domRaw) && isWildcardField(parsed.dowRaw)) {
    return zh ? '每天' : 'Daily';
  }
  if (isWildcardField(parsed.domRaw) && !isWildcardField(parsed.dowRaw)) {
    if (sameSet(dow, [1, 2, 3, 4, 5])) return zh ? '工作日' : 'Weekdays';
    if (sameSet(dow, [0, 6])) return zh ? '周末' : 'Weekends';
    return zh ? weekdaysZhPrefix(dow) : weekdaysEnPrefix(dow);
  }
  if (!isWildcardField(parsed.domRaw) && isWildcardField(parsed.dowRaw)) {
    if (dom.length === 1) {
      return zh ? `每月 ${dom[0]} 日` : `Day ${dom[0]} monthly`;
    }
    return zh ? `每月 ${dom.join('、')} 日` : `Days ${dom.join(', ')} monthly`;
  }
  return null;
}

export function formatCronSchedule(cron: string, lang: CronLanguage = 'en'): string {
  const raw = typeof cron === 'string' ? cron.trim() : '';
  if (!raw) return raw;
  const zh = isChinese(lang);
  const parsed = parseCron(raw);
  if (!parsed) return raw;

  const allWildcard =
    isWildcardField(parsed.minuteRaw) &&
    isWildcardField(parsed.hourRaw) &&
    isWildcardField(parsed.domRaw) &&
    isWildcardField(parsed.monthRaw) &&
    isWildcardField(parsed.dowRaw);
  if (allWildcard) {
    return zh ? '每分钟' : 'Every minute';
  }

  const domMonthDowAllWildcard =
    isWildcardField(parsed.domRaw) && isWildcardField(parsed.monthRaw) && isWildcardField(parsed.dowRaw);

  // Every N minutes: */N * * * *
  const minuteStep = isStarStep(parsed.minuteRaw);
  if (minuteStep !== null && isWildcardField(parsed.hourRaw) && domMonthDowAllWildcard) {
    if (minuteStep === 1) return zh ? '每分钟' : 'Every minute';
    return zh ? `每 ${minuteStep} 分钟` : `Every ${minuteStep} minutes`;
  }

  // Every N hours: M */N * * *
  const hourStep = isStarStep(parsed.hourRaw);
  if (hourStep !== null && domMonthDowAllWildcard) {
    const minuteSingle = isSingleNumber(parsed.minuteRaw);
    if (minuteSingle !== null && isNumberList(parsed.minuteRaw)) {
      if (hourStep === 1) {
        if (minuteSingle === 0) return zh ? '每小时' : 'Every hour';
        return zh ? `每小时第 ${pad2(minuteSingle)} 分` : `Hourly at :${pad2(minuteSingle)}`;
      }
      if (minuteSingle === 0) return zh ? `每 ${hourStep} 小时` : `Every ${hourStep} hours`;
      return zh
        ? `每 ${hourStep} 小时（:${pad2(minuteSingle)}）`
        : `Every ${hourStep} hours at :${pad2(minuteSingle)}`;
    }
  }

  // Hourly at minute: M * * * *
  if (isWildcardField(parsed.hourRaw) && domMonthDowAllWildcard && isNumberList(parsed.minuteRaw)) {
    const times = parsed.minutes.map((m) => pad2(m));
    if (parsed.minutes.length === 1 && parsed.minutes[0] === 0) {
      return zh ? '每小时' : 'Every hour';
    }
    if (zh) return `每小时第 ${joinTimesZh(times)} 分`;
    return `Hourly at :${joinTimesEn(times)}`;
  }

  // Interval within an hour range: */N A-B ...
  if (minuteStep !== null) {
    const hourRange = isRange(parsed.hourRaw);
    if (hourRange) {
      const prefix = describeDayPrefix(parsed, zh);
      if (prefix) {
        const rangeText = `${pad2(hourRange[0])}:00–${pad2(hourRange[1])}:59`;
        if (zh) {
          const intervalText = minuteStep === 1 ? '每分钟' : `每 ${minuteStep} 分钟`;
          return `${prefix} ${rangeText} ${intervalText}`;
        }
        const intervalText = minuteStep === 1 ? 'every minute' : `every ${minuteStep} min`;
        return `${prefix}, ${rangeText} ${intervalText}`;
      }
    }
  }

  // Fixed clock times without steps
  const minutePlain = isNumberList(parsed.minuteRaw);
  const hourPlain = isNumberList(parsed.hourRaw);
  if (minutePlain && hourPlain && parsed.months.length > 0) {
    const times = buildTimes(parsed.hours, parsed.minutes);

    // Daily fixed time
    if (domMonthDowAllWildcard) {
      return zh ? `每天 ${joinTimesZh(times)}` : `Daily at ${joinTimesEn(times)}`;
    }

    // Weekdays / weekends / weekly fixed time
    if (isWildcardField(parsed.domRaw) && isWildcardField(parsed.monthRaw) && !isWildcardField(parsed.dowRaw)) {
      if (sameSet(parsed.dow, [1, 2, 3, 4, 5])) {
        return zh ? `工作日 ${joinTimesZh(times)}` : `Weekdays at ${joinTimesEn(times)}`;
      }
      if (sameSet(parsed.dow, [0, 6])) {
        return zh ? `周末 ${joinTimesZh(times)}` : `Weekends at ${joinTimesEn(times)}`;
      }
      if (zh) return `${weekdaysZhPrefix(parsed.dow)} ${joinTimesZh(times)}`;
      return `${weekdaysEnPrefix(parsed.dow)} at ${joinTimesEn(times)}`;
    }

    // Monthly fixed day
    if (
      !isWildcardField(parsed.domRaw) &&
      isWildcardField(parsed.monthRaw) &&
      isWildcardField(parsed.dowRaw)
    ) {
      if (parsed.dom.length === 1) {
        return zh
          ? `每月 ${parsed.dom[0]} 日 ${joinTimesZh(times)}`
          : `Monthly on day ${parsed.dom[0]} at ${joinTimesEn(times)}`;
      }
      return zh
        ? `每月 ${parsed.dom.join('、')} 日 ${joinTimesZh(times)}`
        : `Monthly on days ${parsed.dom.join(', ')} at ${joinTimesEn(times)}`;
    }

    // Yearly fixed month/day
    if (
      !isWildcardField(parsed.domRaw) &&
      !isWildcardField(parsed.monthRaw) &&
      isWildcardField(parsed.dowRaw)
    ) {
      if (parsed.months.length === 1 && parsed.dom.length === 1) {
        const month = parsed.months[0]!;
        const day = parsed.dom[0]!;
        if (zh) return `每年 ${month} 月 ${day} 日 ${joinTimesZh(times)}`;
        return `Yearly on ${MONTH_EN_SHORT[month - 1]} ${day} at ${joinTimesEn(times)}`;
      }
    }
  }

  return raw;
}

function describeEventName(eventName: string | undefined, zh: boolean): string | null {
  if (!eventName) return null;
  const key = eventName.trim().toLowerCase();
  const map: Record<string, [string, string]> = {
    'file.changed': ['文件变更时', 'When a file changes'],
    'message.mentioned': ['被 @ 提及时', 'When mentioned'],
    'message.received': ['收到新消息时', 'When a message arrives'],
    'task.completed': ['后台任务完成时', 'When a background task completes'],
    'tool.error': ['工具执行失败时', 'When a tool errors'],
    'file.uploaded': ['文件上传时', 'When a file is uploaded'],
  };
  const hit = map[key];
  if (!hit) return null;
  return zh ? hit[0] : hit[1];
}

export function formatRoutineTriggerSummary(
  input: {
    triggerType?: string;
    cron?: string;
    schedule?: { kind?: string; cron?: string };
    triggerDescription?: string;
    eventTrigger?: Record<string, unknown>;
  },
  lang: CronLanguage = 'en',
): string {
  const zh = isChinese(lang);
  const rawType = (input.triggerType ?? input.schedule?.kind ?? 'cron').trim().toLowerCase();
  if (rawType === 'webhook') {
    return zh ? '当 Webhook 被触发时' : 'When webhook is triggered';
  }
  if (rawType === 'event') {
    const desc = input.triggerDescription?.trim();
    if (desc) return desc;
    const eventRecord = input.eventTrigger ?? {};
    const candidate =
      (typeof eventRecord.event === 'string' && eventRecord.event) ||
      (typeof eventRecord.type === 'string' && eventRecord.type) ||
      (typeof eventRecord.name === 'string' && eventRecord.name) ||
      undefined;
    return describeEventName(candidate, zh) ?? (zh ? '当事件触发时' : 'When event occurs');
  }
  if (rawType === 'manual') {
    return zh ? '仅手动触发' : 'Manual trigger';
  }
  const cron = (input.cron ?? input.schedule?.cron ?? '').trim();
  return formatCronSchedule(cron, lang);
}

export function parseCronToVisual(cron: string): VisualCronState {
  const raw = typeof cron === 'string' ? cron.trim() : '';
  const fallback: VisualCronState = {
    frequency: 'custom',
    hour: 9,
    minute: 0,
    weekdays: [1],
    dayOfMonth: 1,
    intervalUnit: 'minute',
    intervalValue: 15,
    customCron: raw,
  };
  if (!raw) return fallback;
  const parsed = parseCron(raw);
  if (!parsed) return fallback;

  const domMonthDowAllWildcard =
    isWildcardField(parsed.domRaw) && isWildcardField(parsed.monthRaw) && isWildcardField(parsed.dowRaw);

  // * * * * * or */N * * * *
  if (isWildcardField(parsed.minuteRaw) && isWildcardField(parsed.hourRaw) && domMonthDowAllWildcard) {
    return {
      ...fallback,
      frequency: 'interval',
      intervalUnit: 'minute',
      intervalValue: 1,
      hour: 0,
      minute: 0,
      customCron: raw,
    };
  }
  const minuteStep = isStarStep(parsed.minuteRaw);
  if (minuteStep !== null && isWildcardField(parsed.hourRaw) && domMonthDowAllWildcard) {
    return {
      ...fallback,
      frequency: 'interval',
      intervalUnit: 'minute',
      intervalValue: Math.min(59, Math.max(1, minuteStep)),
      hour: 0,
      minute: 0,
      customCron: raw,
    };
  }

  // M * * * * (hourly at minute M)
  if (
    isNumberList(parsed.minuteRaw) &&
    parsed.minutes.length === 1 &&
    isWildcardField(parsed.hourRaw) &&
    domMonthDowAllWildcard
  ) {
    return {
      ...fallback,
      frequency: 'hourly',
      minute: parsed.minutes[0]!,
      hour: 0,
      customCron: raw,
    };
  }

  // M */N * * * (interval hours)
  const hourStep = isStarStep(parsed.hourRaw);
  if (
    hourStep !== null &&
    isNumberList(parsed.minuteRaw) &&
    parsed.minutes.length === 1 &&
    domMonthDowAllWildcard
  ) {
    const minute = parsed.minutes[0]!;
    if (hourStep === 1) {
      return {
        ...fallback,
        frequency: 'hourly',
        minute,
        hour: 0,
        customCron: raw,
      };
    }
    return {
      ...fallback,
      frequency: 'interval',
      intervalUnit: 'hour',
      intervalValue: Math.min(23, Math.max(1, hourStep)),
      hour: 0,
      minute,
      customCron: raw,
    };
  }

  // M H * * * / weekdays / weekly / monthly
  if (
    isNumberList(parsed.minuteRaw) &&
    parsed.minutes.length === 1 &&
    isNumberList(parsed.hourRaw) &&
    parsed.hours.length === 1
  ) {
    const minute = parsed.minutes[0]!;
    const hour = parsed.hours[0]!;

    if (domMonthDowAllWildcard) {
      return { ...fallback, frequency: 'daily', hour, minute, customCron: raw };
    }
    if (isWildcardField(parsed.domRaw) && isWildcardField(parsed.monthRaw) && !isWildcardField(parsed.dowRaw)) {
      if (sameSet(parsed.dow, [1, 2, 3, 4, 5])) {
        return { ...fallback, frequency: 'weekdays', hour, minute, weekdays: [1, 2, 3, 4, 5], customCron: raw };
      }
      return {
        ...fallback,
        frequency: 'weekly',
        hour,
        minute,
        weekdays: parsed.dow,
        customCron: raw,
      };
    }
    if (
      !isWildcardField(parsed.domRaw) &&
      parsed.dom.length === 1 &&
      isWildcardField(parsed.monthRaw) &&
      isWildcardField(parsed.dowRaw)
    ) {
      return {
        ...fallback,
        frequency: 'monthly',
        hour,
        minute,
        dayOfMonth: parsed.dom[0]!,
        customCron: raw,
      };
    }
  }

  return fallback;
}

export function buildCronFromVisual(state: VisualCronState): string {
  const hour = Math.min(23, Math.max(0, Math.trunc(Number.isFinite(state.hour) ? state.hour : 0)));
  const minute = Math.min(59, Math.max(0, Math.trunc(Number.isFinite(state.minute) ? state.minute : 0)));
  switch (state.frequency) {
    case 'hourly':
      return `${minute} * * * *`;
    case 'daily':
      return `${minute} ${hour} * * *`;
    case 'weekdays':
      return `${minute} ${hour} * * 1-5`;
    case 'weekly': {
      const days = Array.from(
        new Set(
          (Array.isArray(state.weekdays) ? state.weekdays : [])
            .map((d) => Math.trunc(d))
            .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6),
        ),
      ).sort((a, b) => a - b);
      const list = days.length > 0 ? days.join(',') : '1';
      return `${minute} ${hour} * * ${list}`;
    }
    case 'monthly': {
      const dom = Math.min(31, Math.max(1, Math.trunc(Number.isFinite(state.dayOfMonth) ? state.dayOfMonth : 1)));
      return `${minute} ${hour} ${dom} * *`;
    }
    case 'interval': {
      if (state.intervalUnit === 'hour') {
        const v = Math.min(23, Math.max(1, Math.trunc(Number.isFinite(state.intervalValue) ? state.intervalValue : 1)));
        if (v === 1) return `${minute} * * * *`;
        return `${minute} */${v} * * *`;
      }
      const v = Math.min(59, Math.max(1, Math.trunc(Number.isFinite(state.intervalValue) ? state.intervalValue : 1)));
      if (v === 1) return '* * * * *';
      return `*/${v} * * * *`;
    }
    case 'custom':
    default:
      return (state.customCron ?? '').trim();
  }
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dow: number;
}

function getZonedParts(tsMs: number, formatter: Intl.DateTimeFormat): ZonedParts {
  const parts = formatter.formatToParts(new Date(tsMs));
  const map: Record<string, string> = {};
  for (const p of parts) map[p.type] = p.value;
  const rawHour = Number(map.hour ?? 0);
  return {
    year: Number(map.year ?? 1970),
    month: Number(map.month ?? 1),
    day: Number(map.day ?? 1),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number(map.minute ?? 0),
    dow: WEEKDAY_EN_SHORT_LOOKUP[map.weekday ?? ''] ?? 0,
  };
}

function makeFormatter(timeZone?: string | null): Intl.DateTimeFormat {
  const tz = typeof timeZone === 'string' && timeZone.trim() ? timeZone.trim() : undefined;
  const base: Intl.DateTimeFormatOptions = {
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    weekday: 'short',
  };
  if (tz) {
    try {
      return new Intl.DateTimeFormat('en-US', { ...base, timeZone: tz });
    } catch {
      // fall through to local formatter for invalid IANA zones
    }
  }
  return new Intl.DateTimeFormat('en-US', base);
}

function isValidFutureTimestamp(nextRunAtMs: number | null | undefined, nowMs: number): nextRunAtMs is number {
  return typeof nextRunAtMs === 'number' && Number.isFinite(nextRunAtMs) && nextRunAtMs > 0 && nextRunAtMs >= nowMs - 60_000;
}

export function formatNextRunTime(
  nextRunAtMs: number | null | undefined,
  lang: CronLanguage = 'en',
  options?: { timeZone?: string; nowMs?: number },
): string {
  const nowMs = typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  if (!isValidFutureTimestamp(nextRunAtMs, nowMs)) return '';
  const zh = isChinese(lang);
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = makeFormatter(options?.timeZone);
  } catch {
    return '';
  }
  const target = getZonedParts(nextRunAtMs, formatter);
  const now = getZonedParts(nowMs, formatter);
  const targetDayUtc = Date.UTC(target.year, target.month - 1, target.day);
  const nowDayUtc = Date.UTC(now.year, now.month - 1, now.day);
  const diffDays = Math.round((targetDayUtc - nowDayUtc) / 86_400_000);
  const hhmm = `${pad2(target.hour)}:${pad2(target.minute)}`;

  if (diffDays <= 0) {
    return zh ? `今天 ${hhmm}` : `Today ${hhmm}`;
  }
  if (diffDays === 1) {
    return zh ? `明天 ${hhmm}` : `Tomorrow ${hhmm}`;
  }
  if (diffDays >= 2 && diffDays <= 6) {
    return zh ? `周${WEEKDAY_ZH[target.dow]} ${hhmm}` : `${WEEKDAY_EN_SHORT[target.dow]} ${hhmm}`;
  }
  if (target.year === now.year) {
    return zh
      ? `${target.month}月${target.day}日 ${hhmm}`
      : `${MONTH_EN_SHORT[target.month - 1]} ${target.day}, ${hhmm}`;
  }
  return zh
    ? `${target.year}年${target.month}月${target.day}日 ${hhmm}`
    : `${target.year}-${pad2(target.month)}-${pad2(target.day)} ${hhmm}`;
}

export function formatNextRunFullTime(
  nextRunAtMs: number | null | undefined,
  lang: CronLanguage = 'en',
  options?: { timeZone?: string; nowMs?: number },
): string {
  const nowMs = typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  if (!isValidFutureTimestamp(nextRunAtMs, nowMs)) return '';
  const zh = isChinese(lang);
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = makeFormatter(options?.timeZone);
  } catch {
    return '';
  }
  const target = getZonedParts(nextRunAtMs, formatter);
  const now = getZonedParts(nowMs, formatter);
  const hhmm = `${pad2(target.hour)}:${pad2(target.minute)}`;
  const sameYear = target.year === now.year;
  if (zh) {
    const datePart = sameYear
      ? `${target.month}月${target.day}日`
      : `${target.year}年${target.month}月${target.day}日`;
    return `${datePart} 周${WEEKDAY_ZH[target.dow]} ${hhmm}`;
  }
  const monthDay = `${MONTH_EN_SHORT[target.month - 1]} ${target.day}`;
  const datePart = sameYear ? monthDay : `${monthDay} ${target.year}`;
  return `${WEEKDAY_EN_SHORT[target.dow]}, ${datePart}, ${hhmm}`;
}
