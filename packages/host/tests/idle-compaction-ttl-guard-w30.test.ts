import { describe, expect, it, vi } from 'vitest';
import { IdleCompactionScheduler } from '../src/kernel/engine/idle-compaction.js';

describe('IdleCompactionScheduler TTL guard before hasMicroCompactableBloat (w30)', () => {
  const MIN = 60_000;
  const T0 = 1_000_000;

  it('does not call hasMicroCompactableBloat during the warm cache window, and calls it once ttlIdleMs elapses', async () => {
    const bloatSpy = vi.fn(() => true);
    const compactSpy = vi.fn(async () => true);
    const sched = new IdleCompactionScheduler(
      {
        isRunning: () => false,
        getContextWindowTokens: () => 200_000,
        getMinIdleMs: () => 65 * MIN,
        hasMicroCompactableBloat: bloatSpy,
        compactAgent: compactSpy,
      },
      { idleMs: 5 * MIN, minGrowthTokens: 1_000, capPercent: 90, pollIntervalMs: 30_000 },
    );

    // 20k tokens = 10% (< 55% and < 90% cap)
    sched.markActivity('agent-warm', 20_000, T0);

    // Simulate 30s ticks throughout the 5–65 min warm cache window (up to 64m30s)
    for (let elapsed = 5 * MIN; elapsed < 65 * MIN; elapsed += 30_000) {
      expect(sched.shouldCompactAgent('agent-warm', { now: T0 + elapsed })).toBe(false);
    }
    expect(bloatSpy).not.toHaveBeenCalled();

    // Once ttlIdleMs (65m) has elapsed, hasMicroCompactableBloat IS called and triggers compaction
    expect(sched.shouldCompactAgent('agent-warm', { now: T0 + 65 * MIN })).toBe(true);
    expect(bloatSpy).toHaveBeenCalledTimes(1);
    expect(bloatSpy).toHaveBeenCalledWith('agent-warm');

    // tick() at 65m compacts the agent
    const triggered = await sched.tick(T0 + 65 * MIN);
    expect(triggered).toEqual(['agent-warm']);
    expect(compactSpy).toHaveBeenCalledWith('agent-warm', 20_000);
  });

  it('allows emergency capPercent compaction before ttlIdleMs without calling hasMicroCompactableBloat', () => {
    const bloatSpy = vi.fn(() => true);
    const sched = new IdleCompactionScheduler(
      {
        isRunning: () => false,
        getContextWindowTokens: () => 200_000,
        getMinIdleMs: () => 65 * MIN,
        hasMicroCompactableBloat: bloatSpy,
        compactAgent: async () => true,
      },
      { idleMs: 5 * MIN, minGrowthTokens: 1_000, capPercent: 90 },
    );

    // 180k tokens = 90% >= capPercent
    sched.markActivity('agent-cap', 180_000, T0);

    // Before base idleMs (5m): still blocked, no bloat check
    expect(sched.shouldCompactAgent('agent-cap', { now: T0 + 4 * MIN })).toBe(false);
    expect(bloatSpy).not.toHaveBeenCalled();

    // Between idleMs (5m) and ttlIdleMs (65m): emergency capPercent triggers immediately without bloat check
    expect(sched.shouldCompactAgent('agent-cap', { now: T0 + 6 * MIN })).toBe(true);
    expect(bloatSpy).not.toHaveBeenCalled();
  });

  it('returns false when ttlIdleMs elapses if hasMicroCompactableBloat returns false', () => {
    const bloatSpy = vi.fn(() => false);
    const sched = new IdleCompactionScheduler(
      {
        isRunning: () => false,
        getContextWindowTokens: () => 200_000,
        getMinIdleMs: () => 65 * MIN,
        hasMicroCompactableBloat: bloatSpy,
        compactAgent: async () => true,
      },
      { idleMs: 5 * MIN, minGrowthTokens: 1_000, capPercent: 90 },
    );

    sched.markActivity('agent-clean', 20_000, T0);
    expect(sched.shouldCompactAgent('agent-clean', { now: T0 + 30 * MIN })).toBe(false);
    expect(bloatSpy).not.toHaveBeenCalled();

    expect(sched.shouldCompactAgent('agent-clean', { now: T0 + 65 * MIN })).toBe(false);
    expect(bloatSpy).toHaveBeenCalledTimes(1);
  });
});
