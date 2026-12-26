import { describe, expect, it } from 'vitest';
import {
  buildCronFromVisual,
  formatCronSchedule,
  formatNextRunFullTime,
  formatNextRunTime,
  formatRoutineTriggerSummary,
  isValidCronExpression,
  normalizeCronMacro,
  parseCronToVisual,
} from '../src/cron-humanize.js';

describe('normalizeCronMacro', () => {
  it('normalizes common aliases', () => {
    expect(normalizeCronMacro('@hourly')).toBe('0 * * * *');
    expect(normalizeCronMacro('@daily')).toBe('0 0 * * *');
    expect(normalizeCronMacro('@midnight')).toBe('0 0 * * *');
    expect(normalizeCronMacro('@weekly')).toBe('0 0 * * 0');
    expect(normalizeCronMacro('@monthly')).toBe('0 0 1 * *');
    expect(normalizeCronMacro('@yearly')).toBe('0 0 1 1 *');
    expect(normalizeCronMacro('@annually')).toBe('0 0 1 1 *');
    expect(normalizeCronMacro('@every 10m')).toBe('*/10 * * * *');
    expect(normalizeCronMacro('@every 2h')).toBe('0 */2 * * *');
    expect(normalizeCronMacro('@every 10 m')).toBe('*/10 * * * *');
    expect(normalizeCronMacro('@every 2 h')).toBe('0 */2 * * *');
    expect(normalizeCronMacro('@every 60m')).toBe('@every 60m');
    expect(normalizeCronMacro('@every 24h')).toBe('@every 24h');
  });

  it('normalizes weekday 7 to 0', () => {
    expect(normalizeCronMacro('0 4 * * 7')).toBe('0 4 * * 0');
    expect(normalizeCronMacro('0 4 * * 1,7')).toBe('0 4 * * 1,0');
    expect(normalizeCronMacro('0 4 * * 5-7')).toBe('0 4 * * 5-7');
  });
});

describe('isValidCronExpression', () => {
  it('accepts standard and macro expressions including weekday 7', () => {
    expect(isValidCronExpression('0 9 * * *')).toBe(true);
    expect(isValidCronExpression('0 4 * * 7')).toBe(true);
    expect(isValidCronExpression('0 4 * * 5-7')).toBe(true);
    expect(isValidCronExpression('*/10 9-22 1 * *')).toBe(true);
    expect(isValidCronExpression('@daily')).toBe(true);
    expect(isValidCronExpression('@every 15m')).toBe(true);
    expect(isValidCronExpression('@every 2h')).toBe(true);
  });

  it('rejects invalid expressions', () => {
    expect(isValidCronExpression('')).toBe(false);
    expect(isValidCronExpression('* * * *')).toBe(false);
    expect(isValidCronExpression('60 * * * *')).toBe(false);
    expect(isValidCronExpression('* 24 * * *')).toBe(false);
    expect(isValidCronExpression('* * 0 * *')).toBe(false);
    expect(isValidCronExpression('* * * 13 *')).toBe(false);
    expect(isValidCronExpression('* * * * 8')).toBe(false);
    expect(isValidCronExpression('*/0 * * * *')).toBe(false);
    expect(isValidCronExpression('5-2 * * * *')).toBe(false);
    expect(isValidCronExpression('@every 0m')).toBe(false);
    expect(isValidCronExpression('@unknown')).toBe(false);
  });
});

describe('formatCronSchedule', () => {
  const cases: Array<[string, string, string]> = [
    ['* * * * *', '每分钟', 'Every minute'],
    ['*/1 * * * *', '每分钟', 'Every minute'],
    ['*/10 * * * *', '每 10 分钟', 'Every 10 minutes'],
    ['0 * * * *', '每小时', 'Every hour'],
    ['15 * * * *', '每小时第 15 分', 'Hourly at :15'],
    ['0 */2 * * *', '每 2 小时', 'Every 2 hours'],
    ['30 */2 * * *', '每 2 小时（:30）', 'Every 2 hours at :30'],
    ['0 9 * * *', '每天 09:00', 'Daily at 09:00'],
    ['0 9,21 * * *', '每天 09:00、21:00', 'Daily at 09:00, 21:00'],
    ['0 15 * * 1-5', '工作日 15:00', 'Weekdays at 15:00'],
    ['0 9 * * 0,6', '周末 09:00', 'Weekends at 09:00'],
    ['0 9 * * 6,0', '周末 09:00', 'Weekends at 09:00'],
    ['0 9 * * 6,7', '周末 09:00', 'Weekends at 09:00'],
    ['0 9 * * 0,7', '每周日 09:00', 'Sundays at 09:00'],
    ['0 4 * * 0', '每周日 04:00', 'Sundays at 04:00'],
    ['0 4 * * 7', '每周日 04:00', 'Sundays at 04:00'],
    ['0 10 * * 1', '每周一 10:00', 'Mondays at 10:00'],
    ['0 9 * * 1,3,5', '每周一、三、五 09:00', 'Mon, Wed, Fri at 09:00'],
    ['0 10 15 * *', '每月 15 日 10:00', 'Monthly on day 15 at 10:00'],
    ['0 10 1,15 * *', '每月 1、15 日 10:00', 'Monthly on days 1, 15 at 10:00'],
    ['0 20 28 12 *', '每年 12 月 28 日 20:00', 'Yearly on Dec 28 at 20:00'],
    ['*/10 9-22 1 * *', '每月 1 日 09:00–22:59 每 10 分钟', 'Day 1 monthly, 09:00–22:59 every 10 min'],
    ['*/15 9-18 * * 1-5', '工作日 09:00–18:59 每 15 分钟', 'Weekdays, 09:00–18:59 every 15 min'],
    ['*/30 8-20 * * *', '每天 08:00–20:59 每 30 分钟', 'Daily, 08:00–20:59 every 30 min'],
  ];

  for (const [cron, zh, en] of cases) {
    it(`formats ${cron}`, () => {
      expect(formatCronSchedule(cron, 'zh')).toBe(zh);
      expect(formatCronSchedule(cron, 'zh-CN')).toBe(zh);
      expect(formatCronSchedule(cron, 'en')).toBe(en);
    });
  }

  it('formats macros', () => {
    expect(formatCronSchedule('@hourly', 'zh')).toBe('每小时');
    expect(formatCronSchedule('@daily', 'en')).toBe('Daily at 00:00');
    expect(formatCronSchedule('@weekly', 'zh')).toBe('每周日 00:00');
    expect(formatCronSchedule('@monthly', 'en')).toBe('Monthly on day 1 at 00:00');
    expect(formatCronSchedule('@yearly', 'zh')).toBe('每年 1 月 1 日 00:00');
    expect(formatCronSchedule('@every 10m', 'en')).toBe('Every 10 minutes');
    expect(formatCronSchedule('@every 2h', 'zh')).toBe('每 2 小时');
  });

  it('covers production-like samples', () => {
    expect(formatCronSchedule('10 22 * * *', 'zh')).toBe('每天 22:10');
    expect(formatCronSchedule('0 10 15 * *', 'zh')).toBe('每月 15 日 10:00');
    expect(formatCronSchedule('0 9 * * 1-5', 'zh')).toBe('工作日 09:00');
  });

  it('falls back to raw trimmed cron for unrecognized or invalid input', () => {
    expect(formatCronSchedule('  0 20 28 12 *  ', 'zh')).toBe('每年 12 月 28 日 20:00');
    expect(formatCronSchedule('not a cron', 'zh')).toBe('not a cron');
    expect(formatCronSchedule('1,2,3 4-5 1 * 2', 'en')).toBe('1,2,3 4-5 1 * 2');
    expect(formatCronSchedule('', 'zh')).toBe('');
  });
});

describe('formatRoutineTriggerSummary', () => {
  it('handles all trigger types', () => {
    expect(formatRoutineTriggerSummary({ triggerType: 'webhook' }, 'zh')).toBe('当 Webhook 被触发时');
    expect(formatRoutineTriggerSummary({ triggerType: 'webhook' }, 'en')).toBe('When webhook is triggered');
    expect(formatRoutineTriggerSummary({ triggerType: 'manual' }, 'zh')).toBe('仅手动触发');
    expect(formatRoutineTriggerSummary({ triggerType: 'manual' }, 'en')).toBe('Manual trigger');
    expect(
      formatRoutineTriggerSummary({ triggerType: 'cron', cron: '0 4 * * 0' }, 'zh'),
    ).toBe('每周日 04:00');
    expect(
      formatRoutineTriggerSummary({ schedule: { kind: 'cron', cron: '0 9 * * 1-5' } }, 'en'),
    ).toBe('Weekdays at 09:00');
  });

  it('prefers trigger description and translates common events', () => {
    expect(
      formatRoutineTriggerSummary(
        { triggerType: 'event', triggerDescription: 'On message' },
        'en',
      ),
    ).toBe('On message');
    expect(
      formatRoutineTriggerSummary(
        { triggerType: 'event', eventTrigger: { event: 'file.changed' } },
        'zh',
      ),
    ).toBe('文件变更时');
    expect(
      formatRoutineTriggerSummary(
        { triggerType: 'event', eventTrigger: { event: 'message.mentioned' } },
        'en',
      ),
    ).toBe('When mentioned');
    expect(formatRoutineTriggerSummary({ triggerType: 'event' }, 'en')).toBe('When event occurs');
    expect(formatRoutineTriggerSummary({ triggerType: 'event' }, 'zh')).toBe('当事件触发时');
  });
});

describe('visual cron round-trip', () => {
  it('parses standard schedules into visual state and back', () => {
    const samples = [
      '0 * * * *',
      '0 9 * * *',
      '0 9 * * 1-5',
      '0 4 * * 0',
      '0 9 * * 1,3,5',
      '0 10 15 * *',
      '*/15 * * * *',
      '0 */2 * * *',
      '@daily',
    ];
    for (const cron of samples) {
      const state = parseCronToVisual(cron);
      expect(state.frequency).not.toBe('custom');
      expect(buildCronFromVisual(state)).toBe(normalizeCronMacro(cron));
    }
  });

  it('keeps complex expressions in custom without destroying them', () => {
    for (const cron of ['*/10 9-22 1 * *', '0 20 28 12 *', '0 9 * * 0,6', 'bad cron']) {
      const state = parseCronToVisual(cron);
      if (cron === '0 9 * * 0,6') {
        expect(state.frequency).toBe('weekly');
        expect(buildCronFromVisual(state)).toBe(cron);
      } else {
        expect(state.frequency).toBe('custom');
        expect(state.customCron).toBe(cron);
        expect(buildCronFromVisual(state)).toBe(cron);
      }
    }
  });

  it('builds cron from visual choices', () => {
    const base = parseCronToVisual('0 9 * * *');
    expect(buildCronFromVisual({ ...base, frequency: 'hourly', minute: 30 })).toBe('30 * * * *');
    expect(buildCronFromVisual({ ...base, frequency: 'weekdays', hour: 15, minute: 0 })).toBe('0 15 * * 1-5');
    expect(
      buildCronFromVisual({ ...base, frequency: 'weekly', hour: 4, minute: 0, weekdays: [0] }),
    ).toBe('0 4 * * 0');
    expect(
      buildCronFromVisual({ ...base, frequency: 'weekly', hour: 9, minute: 0, weekdays: [5, 1, 3, 3] }),
    ).toBe('0 9 * * 1,3,5');
    expect(
      buildCronFromVisual({ ...base, frequency: 'monthly', hour: 10, minute: 0, dayOfMonth: 15 }),
    ).toBe('0 10 15 * *');
    expect(
      buildCronFromVisual({
        ...base,
        frequency: 'interval',
        intervalUnit: 'minute',
        intervalValue: 15,
      }),
    ).toBe('*/15 * * * *');
    expect(
      buildCronFromVisual({
        ...base,
        frequency: 'interval',
        intervalUnit: 'hour',
        intervalValue: 2,
      }),
    ).toBe('0 */2 * * *');
    expect(
      buildCronFromVisual({ ...base, frequency: 'weekly', hour: 9, minute: 30, weekdays: [] }),
    ).toBe('30 9 * * 1');
    const hourIntervalWithMinute = parseCronToVisual('30 */3 * * *');
    expect(hourIntervalWithMinute.frequency).toBe('interval');
    expect(hourIntervalWithMinute.intervalUnit).toBe('hour');
    expect(hourIntervalWithMinute.intervalValue).toBe(3);
    expect(hourIntervalWithMinute.minute).toBe(30);
    expect(buildCronFromVisual(hourIntervalWithMinute)).toBe('30 */3 * * *');
    expect(
      buildCronFromVisual({ ...base, frequency: 'custom', customCron: '0 20 28 12 *' }),
    ).toBe('0 20 28 12 *');
  });
});

describe('formatNextRunTime', () => {
  const nowMs = Date.UTC(2026, 11, 26, 12, 0, 0); // 2026-12-26 12:00 UTC (Saturday)

  it('returns empty for invalid or past timestamps', () => {
    expect(formatNextRunTime(null, 'en', { nowMs })).toBe('');
    expect(formatNextRunTime(undefined, 'en', { nowMs })).toBe('');
    expect(formatNextRunTime(0, 'en', { nowMs })).toBe('');
    expect(formatNextRunTime(Number.NaN, 'en', { nowMs })).toBe('');
    expect(formatNextRunTime(nowMs - 120_000, 'en', { nowMs })).toBe('');
  });

  it('formats today, tomorrow, upcoming weekday, same year and cross year', () => {
    const inOneHour = nowMs + 60 * 60_000;
    expect(formatNextRunTime(inOneHour, 'zh', { timeZone: 'UTC', nowMs })).toBe('今天 13:00');
    expect(formatNextRunTime(inOneHour, 'en', { timeZone: 'UTC', nowMs })).toBe('Today 13:00');

    const tomorrow = Date.UTC(2026, 11, 27, 4, 0, 0);
    expect(formatNextRunTime(tomorrow, 'zh', { timeZone: 'UTC', nowMs })).toBe('明天 04:00');
    expect(formatNextRunTime(tomorrow, 'en', { timeZone: 'UTC', nowMs })).toBe('Tomorrow 04:00');

    const inThreeDays = Date.UTC(2026, 11, 29, 15, 30, 0);
    expect(formatNextRunTime(inThreeDays, 'zh', { timeZone: 'UTC', nowMs })).toBe('周二 15:30');
    expect(formatNextRunTime(inThreeDays, 'en', { timeZone: 'UTC', nowMs })).toBe('Tue 15:30');

    const earlyYearNow = Date.UTC(2026, 0, 5, 12, 0, 0);
    const laterThisYear = Date.UTC(2026, 11, 28, 20, 0, 0);
    expect(
      formatNextRunTime(laterThisYear, 'zh', { timeZone: 'UTC', nowMs: earlyYearNow }),
    ).toBe('12月28日 20:00');
    expect(
      formatNextRunTime(laterThisYear, 'en', { timeZone: 'UTC', nowMs: earlyYearNow }),
    ).toBe('Dec 28, 20:00');

    const nextYear = Date.UTC(2027, 0, 15, 9, 5, 0);
    expect(formatNextRunTime(nextYear, 'zh', { timeZone: 'UTC', nowMs })).toBe('2027年1月15日 09:05');
    expect(formatNextRunTime(nextYear, 'en', { timeZone: 'UTC', nowMs })).toBe('2027-01-15 09:05');
  });

  it('is timezone aware', () => {
    // 2026-12-26 20:00 UTC == 2026-12-27 04:00 Asia/Shanghai (tomorrow relative to 20:00 local)
    const shanghaiNext = Date.UTC(2026, 11, 26, 20, 0, 0);
    expect(
      formatNextRunTime(shanghaiNext, 'zh', { timeZone: 'Asia/Shanghai', nowMs }),
    ).toBe('明天 04:00');
    expect(
      formatNextRunTime(shanghaiNext, 'en', { timeZone: 'Asia/Shanghai', nowMs }),
    ).toBe('Tomorrow 04:00');
    // In UTC the same instant is today 20:00
    expect(formatNextRunTime(shanghaiNext, 'en', { timeZone: 'UTC', nowMs })).toBe('Today 20:00');
  });

  it('formats detail/full timestamps', () => {
    const instant = Date.UTC(2026, 11, 26, 20, 0, 0);
    expect(
      formatNextRunFullTime(instant, 'zh', { timeZone: 'Asia/Shanghai', nowMs }),
    ).toBe('12月27日 周日 04:00');
    expect(
      formatNextRunFullTime(instant, 'en', { timeZone: 'Asia/Shanghai', nowMs }),
    ).toBe('Sun, Dec 27, 04:00');
  });
});
