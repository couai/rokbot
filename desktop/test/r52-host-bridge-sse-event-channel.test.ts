import { describe, expect, it, vi } from 'vitest';
import { HostBridge } from '../src/main/host-bridge.js';
import type { CredentialStore } from '../src/main/credential-store.js';
import type { HostEvent } from '../src/shared/desktop-bridge.js';

describe('r52 HostBridge SSE event header fallback channel', () => {
  it('propagates event: agent-upserted as channel when data JSON omits channel', async () => {
    const received: Array<{ stream: 'events' | 'notifications'; event: HostEvent }> = [];
    let emitDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      emitDone = resolve;
    });

    const sseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(
          enc.encode(
            'id: 42\nevent: agent-upserted\ndata: {"agent":{"id":"a1","name":"Bot","isRunning":true}}\n\n',
          ),
        );
        controller.enqueue(
          enc.encode(
            'id: 43\nevent: message\ndata: {"channel":"agents","payload":{"agents":[{"id":"a1","name":"Bot"}]}}\n\n',
          ),
        );
        controller.close();
      },
    });

    const mockFetch = vi.fn(async () => {
      return new Response(sseBody, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as unknown as typeof fetch;

    const mockStore = {
      getCredentials: vi.fn(async () => ({
        account: {
          id: 'acct-1',
          gatewayUrl: 'http://127.0.0.1:4199',
          deviceId: 'dev-1',
          label: 'Local',
          pairedAt: 1,
          preferTailcat: false,
        },
        token: 'tok-test',
      })),
    } as unknown as CredentialStore;

    const bridge = new HostBridge({
      store: mockStore,
      platform: 'darwin',
      clientDeviceId: 'cli-1',
      fetchImpl: mockFetch,
      sleepFn: () => new Promise<void>(() => {}),
      onEvent: (stream, event) => {
        received.push({ stream, event });
        if (received.length >= 2) emitDone();
      },
    });

    bridge.ensureStream('events', ['agents', 'agent-upserted']);
    await Promise.race([
      donePromise,
      new Promise<void>((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for SSE frames')), 2000)),
    ]);
    bridge.stopAllStreams();

    expect(received).toHaveLength(2);
    expect(received[0]?.event.channel).toBe('agent-upserted');
    expect(received[0]?.event.event).toBe('agent-upserted');
    expect(received[0]?.event.payload).toEqual({
      agent: { id: 'a1', name: 'Bot', isRunning: true },
    });

    expect(received[1]?.event.channel).toBe('agents');
    expect(received[1]?.event.payload).toEqual({
      agents: [{ id: 'a1', name: 'Bot' }],
    });
  });
});
