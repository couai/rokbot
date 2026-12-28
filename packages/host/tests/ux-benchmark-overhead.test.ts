import { describe, expect, it } from 'vitest';
import { firstWireOverheadMs, meanDispatchOverheadMs } from '../benchmarks/host-driver.js';

describe('benchmark first-provider dispatch attribution', () => {
  it('counts the first attempt regardless of HTTP status, retry delay or tool work', () => {
    const wires = [
      { timestampMs: 60, statusCode: 200 },
      { timestampMs: 128, statusCode: 429 },
      { timestampMs: 482, statusCode: 200 },
      { timestampMs: 1500, statusCode: 200 },
    ];
    const turn = { promptSentAtMs: 100, ttftMs: 1420, latencyMs: 1800 };
    expect(meanDispatchOverheadMs(wires, [turn])).toBe(28);
    expect(turn).toEqual({ promptSentAtMs: 100, ttftMs: 1420, latencyMs: 1800 });
    expect(firstWireOverheadMs(wires, 128, 128)).toBe(0);
    expect(firstWireOverheadMs(wires, 129, 470)).toBeNull();
  });

  it('uses independent bounded windows and ignores chat seeds and late worker requests', () => {
    const wires = [45, 125, 140, 250, 381, 450].map((timestampMs) => ({ timestampMs }));
    const turns = [
      { promptSentAtMs: 100, ttftMs: 55, latencyMs: 120 },
      { promptSentAtMs: 350, ttftMs: 42, latencyMs: 150 },
    ];
    expect(meanDispatchOverheadMs(wires, turns)).toBe(28);
    expect(meanDispatchOverheadMs(wires.filter((w) => w.timestampMs !== 381), turns)).toBeNull();
    expect(meanDispatchOverheadMs(wires, [turns[0]!, turns[0]!])).toBeNull();
    expect(meanDispatchOverheadMs(wires, [])).toBeNull();
  });

  it('uses the initial send of an interjected run and excludes the transcript preflight', () => {
    const wires = [108, 138, 920].map((timestampMs) => ({ timestampMs }));
    const turn = { promptSentAtMs: 100, ttftMs: 1200, latencyMs: 1600 };
    expect(meanDispatchOverheadMs(wires, [turn], [50, 110, 450, 520])).toBe(28);
  });
});
