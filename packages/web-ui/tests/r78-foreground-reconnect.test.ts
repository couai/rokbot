import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserTransport } from '@/transport/browser-transport';

function createControllableSseResponse(init?: RequestInit): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder();
      controller.enqueue(enc.encode(':ping\n\n'));
      init?.signal?.addEventListener('abort', () => {
        try {
          controller.close();
        } catch {
          // ignore
        }
      });
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('r78 BrowserTransport foreground reconnect', () => {
  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
  });

  it('reconnects both /events and /notifications/events after returning from hidden >= 5s with updated foreground header', async () => {
    vi.useFakeTimers();
    const calls: Array<{ url: string; foreground: string | null }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        foreground: headers.get('x-rokbot-foreground'),
      });
      return createControllableSseResponse(init);
    };

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });

    const transport = new BrowserTransport(fetchImpl);
    const unsub = transport.subscribeEvents({
      onEvent: () => undefined,
    });

    await Promise.resolve();
    await Promise.resolve();

    const initialEvents = calls.filter((c) => c.url.includes('/events') && !c.url.includes('/notifications/events')).length;
    const initialNotifs = calls.filter((c) => c.url.includes('/notifications/events')).length;
    expect(initialEvents).toBe(1);
    expect(initialNotifs).toBe(1);
    expect(calls.find((c) => c.url.includes('/notifications/events'))?.foreground).toBe('1');

    // Go hidden for 6 seconds.
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(6_000);

    // Return to foreground.
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(50);

    const eventsCalls = calls.filter((c) => c.url.includes('/events') && !c.url.includes('/notifications/events'));
    const notifCalls = calls.filter((c) => c.url.includes('/notifications/events'));

    expect(eventsCalls.length).toBeGreaterThanOrEqual(2);
    expect(notifCalls.length).toBeGreaterThanOrEqual(3);
    expect(notifCalls[1]?.foreground).toBe('0');
    expect(notifCalls[notifCalls.length - 1]?.foreground).toBe('1');

    unsub();
  });
});
