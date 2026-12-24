import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  buildTrayStateSignature,
  StreamEventCoalescer,
} from '../src/main/stream-coalescer.js';

describe('Desktop 60fps perf helpers', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('coalesces high-frequency transcript updated frames per (agentId, entryId)', () => {
    vi.useFakeTimers();
    const received: unknown[] = [];
    const coalescer = new StreamEventCoalescer((e) => received.push(e), 16);

    for (let i = 1; i <= 10; i += 1) {
      coalescer.enqueue({
        stream: 'events',
        event: {
          channel: 'transcript',
          payload: {
            type: 'updated',
            agentId: 'bot-1',
            entry: { id: 'e-1', kind: 'message', content: `chunk-${i}` },
          },
        },
      });
    }

    expect(received.length).toBe(0);
    vi.advanceTimersByTime(16);
    expect(received.length).toBe(1);
    const first = received[0] as { event: { payload: { entry: { content: string } } } };
    expect(first.event.payload.entry.content).toBe('chunk-10');
  });

  it('concatenates reasoning deltas and flushes strictly before barrier events', () => {
    vi.useFakeTimers();
    const received: Array<{ channel?: string; payload: Record<string, unknown> }> = [];
    const coalescer = new StreamEventCoalescer(
      (e) => received.push({ channel: e.event.channel, payload: e.event.payload as Record<string, unknown> }),
      16,
    );

    coalescer.enqueue({
      stream: 'events',
      event: { channel: 'reasoning', payload: { agentId: 'bot-1', entryId: 'r-1', delta: 'Hel' } },
    });
    coalescer.enqueue({
      stream: 'events',
      event: { channel: 'reasoning', payload: { agentId: 'bot-1', entryId: 'r-1', delta: 'lo!' } },
    });
    // Barrier event must flush coalesced reasoning first to preserve ordering
    coalescer.enqueue({
      stream: 'events',
      event: {
        channel: 'transcript',
        payload: { type: 'appended', agentId: 'bot-1', entry: { id: 'e-2', kind: 'turn-ended' } },
      },
    });

    expect(received.length).toBe(2);
    expect(received[0]!.channel).toBe('reasoning');
    expect(received[0]!.payload.delta).toBe('Hello!');
    expect(received[1]!.channel).toBe('transcript');
  });

  it('produces identical tray signatures for equivalent states and detects real changes', () => {
    const base = {
      status: 'connected',
      detail: undefined,
      updateAvailable: false,
      updateReadyToInstall: false,
      badgeCount: 3,
      language: 'zh-CN',
      attentionBots: [{ id: 'a1', label: 'Alpha', reason: 'unread' }],
    };
    const same = { ...base, attentionBots: [{ id: 'a1', label: 'Alpha', reason: 'unread' }] };
    const changed = { ...base, badgeCount: 4 };

    expect(buildTrayStateSignature(base)).toBe(buildTrayStateSignature(same));
    expect(buildTrayStateSignature(base)).not.toBe(buildTrayStateSignature(changed));
  });
});
