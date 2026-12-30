import { describe, expect, it, vi } from 'vitest';
import { createIdleCompaction } from '../src/kernel/runtime-services.js';

type CompactParams = { summaryThresholdTokens: number };

function makeDeps(candidate: unknown, overrides: { getMinIdleMs?: (agentId: string) => number } = {}) {
  const compactIfNeeded = vi.fn(async (_p: CompactParams) => ({ compacted: true }));
  const scheduler = createIdleCompaction({
    db: {
      db: { open: true },
      getAgentRecord: () => ({ ownerUserId: 'u1' }),
      getLatestActiveCompaction: () => null,
      getActiveTranscriptAfterSeq: () => [],
    },
    router: { resolveCandidates: () => [candidate] },
    turns: { busy: () => false },
    toolSpills: {},
    observations: { lastMicroCompactionByAgent: new Map() },
    memoryExtractor: { flushBeforeCompaction: async () => {} },
    compactIfNeeded,
    invalidateSentPrefixState: () => {},
    compactIdleWorkersForAgent: async () => 0,
  } as never);
  // createIdleCompaction 固定了 TTL 推导，长 TTL 场景需直接覆盖 handler。
  const inner = scheduler as unknown as { handlers: Record<string, unknown> };
  inner.handlers = { ...inner.handlers, ...overrides };
  return { compactIfNeeded, scheduler };
}

// 绕过调度器自身的 idle/百分比门控，专测 compactAgent 内部的阈值决策。
async function runIdleCompaction(candidate: unknown, estimatedTokens: number) {
  const { compactIfNeeded, scheduler } = makeDeps(candidate);
  vi.spyOn(scheduler, 'shouldCompactAgent').mockReturnValue(true);
  scheduler.markActivity('a1', estimatedTokens);
  await scheduler.tick();
  return compactIfNeeded;
}

describe('RD-117 D — idle compaction threshold: configured first, half-window fallback', () => {
  it('uses the configured summaryThresholdTokens when set', async () => {
    const compactIfNeeded = await runIdleCompaction(
      { contextMode: 'auto', summaryThresholdTokens: 40_000, contextWindowTokens: 1_000_000 },
      45_000,
    );
    expect(compactIfNeeded).toHaveBeenCalledTimes(1);
    expect(compactIfNeeded.mock.calls[0]![0].summaryThresholdTokens).toBe(40_000);
  });

  it('falls back to half the context window when no threshold is configured', async () => {
    const compactIfNeeded = await runIdleCompaction(
      { contextMode: 'auto', summaryThresholdTokens: null, contextWindowTokens: 128_000 },
      70_000,
    );
    expect(compactIfNeeded).toHaveBeenCalledTimes(1);
    expect(compactIfNeeded.mock.calls[0]![0].summaryThresholdTokens).toBe(64_000);
  });

  it('never compacts in manual context mode', async () => {
    const compactIfNeeded = await runIdleCompaction(
      { contextMode: 'manual', summaryThresholdTokens: 40_000, contextWindowTokens: 1_000_000 },
      45_000,
    );
    expect(compactIfNeeded).not.toHaveBeenCalled();
  });

  it('unstubbed tick() triggers at 45k on a 1M window when threshold is configured at 40k', async () => {
    const { compactIfNeeded, scheduler } = makeDeps(
      { contextMode: 'auto', summaryThresholdTokens: 40_000, contextWindowTokens: 1_000_000 },
    );
    scheduler.markActivity('a1', 45_000, Date.now() - 10 * 60_000);
    await scheduler.tick(Date.now());
    expect(compactIfNeeded).toHaveBeenCalledTimes(1);
    expect(compactIfNeeded.mock.calls[0]![0].summaryThresholdTokens).toBe(40_000);
  });

  it('unstubbed tick() does not trigger at 30k when threshold is configured at 40k', async () => {
    const { compactIfNeeded, scheduler } = makeDeps(
      { contextMode: 'auto', summaryThresholdTokens: 40_000, contextWindowTokens: 1_000_000 },
    );
    scheduler.markActivity('a1', 30_000, Date.now() - 10 * 60_000);
    await scheduler.tick(Date.now());
    expect(compactIfNeeded).not.toHaveBeenCalled();
  });

  it('unstubbed tick() keeps the legacy window-percent guard when no threshold is configured', async () => {
    // threshold unset -> only the 80%-of-window guard can trigger; 70k/128k = 54.7% must NOT fire.
    const below = makeDeps({ contextMode: 'auto', summaryThresholdTokens: null, contextWindowTokens: 128_000 });
    below.scheduler.markActivity('a1', 70_000, Date.now() - 10 * 60_000);
    await below.scheduler.tick(Date.now());
    expect(below.compactIfNeeded).not.toHaveBeenCalled();

    // 110k/128k = 85.9% crosses capPercent -> fires with the half-window fallback (64k).
    const above = makeDeps({ contextMode: 'auto', summaryThresholdTokens: null, contextWindowTokens: 128_000 });
    above.scheduler.markActivity('a1', 110_000, Date.now() - 10 * 60_000);
    await above.scheduler.tick(Date.now());
    expect(above.compactIfNeeded).toHaveBeenCalledTimes(1);
    expect(above.compactIfNeeded.mock.calls[0]![0].summaryThresholdTokens).toBe(64_000);
  });

  it('unstubbed tick() still fires the emergency capPercent guard when idle is below the threshold TTL', async () => {
    // 950k/1M = 95% >= capPercent(90) with a 40k threshold configured. Activity was only
    // idleMs ago (past cfg.idleMs=5m, but well under getMinIdleMs TTL), so the threshold
    // branch would return false — the emergency guard must still fire regardless.
    const { compactIfNeeded, scheduler } = makeDeps(
      { contextMode: 'auto', summaryThresholdTokens: 40_000, contextWindowTokens: 1_000_000 },
      { getMinIdleMs: () => 65 * 60_000 },
    );
    scheduler.markActivity('a1', 950_000, Date.now() - 6 * 60_000);
    await scheduler.tick(Date.now());
    expect(compactIfNeeded).toHaveBeenCalledTimes(1);
    expect(compactIfNeeded.mock.calls[0]![0].summaryThresholdTokens).toBe(40_000);
  });
});
