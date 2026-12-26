import { describe, expect, it } from 'vitest';
import {
  MicActivityMonitor,
  classifyMicError,
  computeRedialDelayMs,
  describeMicFault,
} from '../src/lib/voice-diagnostics';
import { buildTimezoneGroups, filterTimezoneGroups, formatUtcOffset } from '../src/lib/timezones';

describe('Batch 1: voice-diagnostics', () => {
  it('classifies DOM mic errors into granular faults', () => {
    expect(classifyMicError({ name: 'NotAllowedError', message: 'Permission denied' })).toBe('mic_denied');
    expect(classifyMicError({ name: 'NotReadableError', message: 'Device busy' })).toBe('mic_in_use');
    expect(classifyMicError({ name: 'NotFoundError', message: 'Requested device not found' })).toBe('mic_unplugged');
    expect(classifyMicError({ name: 'AbortError' })).toBe('mic_stall');
    expect(classifyMicError(null, true)).toBe('prompt_unanswered');
    expect(describeMicFault('mic_in_use', 'zh-CN').title).toContain('占用');
    expect(describeMicFault('mic_in_use', 'en').title.toLowerCase()).toContain('in use');
  });

  it('computes bounded exponential redial delays', () => {
    expect(computeRedialDelayMs(0)).toBe(1200);
    expect(computeRedialDelayMs(1)).toBe(2500);
    expect(computeRedialDelayMs(2)).toBe(4500);
    expect(computeRedialDelayMs(10)).toBe(4500);
  });

  it('detects mic_stall and mic_silent while unmuted', () => {
    let now = 0;
    const faults: string[] = [];
    const monitor = new MicActivityMonitor({
      stallAfterMs: 2000,
      silentAfterMs: 3000,
      now: () => now,
      onFault: (f) => faults.push(f),
    });

    monitor.recordPcm(new Float32Array(128)); // all zeros
    now = 1000;
    monitor.recordPcm(new Float32Array(128));
    now = 2200;
    monitor.recordPcm(new Float32Array(128));
    now = 3200;
    expect(monitor.check()).toBe('mic_silent');

    now = 6000;
    expect(monitor.check()).toBe('mic_stall');
    expect(faults).toEqual(['mic_silent', 'mic_stall']);

    // Muted clears fault reporting
    monitor.setMuted(true);
    now = 20000;
    expect(monitor.check()).toBeNull();
  });
});

describe('Batch 1: timezones helper', () => {
  it('groups IANA timezones by region with live UTC offsets and search filtering', () => {
    expect(formatUtcOffset(480)).toBe('UTC+08:00');
    expect(formatUtcOffset(-300)).toBe('UTC-05:00');
    const groups = buildTimezoneGroups(['Asia/Shanghai', 'America/New_York', 'Europe/London', 'UTC']);
    expect(groups.map((g) => g.region)).toEqual(['Asia', 'America', 'Europe', 'UTC']);
    const filtered = filterTimezoneGroups(groups, 'shanghai');
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.entries[0]?.id).toBe('Asia/Shanghai');
    expect(filtered[0]?.entries[0]?.offsetLabel).toBe('UTC+08:00');
  });
});
