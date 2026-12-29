import { afterEach, describe, expect, it, vi } from 'vitest';
import { SseReplayCursor } from '@rokbot/protocol';
import { saveBrowserAccounts, saveLastAccountId } from '@/storage/local-cache';
import { BrowserTransport } from '@/transport/browser-transport';

const transcript = JSON.stringify({
  channel: 'transcript',
  payload: { agentId: 'bot', type: 'updated', entry: { id: 'same-entry', kind: 'message' } },
});
const event = (id: string) => `id: ${id}\ndata: ${transcript}\n\n`;
const notification = (id: string) =>
  `id: ${id}\nevent: notification\ndata: ${JSON.stringify({ id, type: 'message' })}\n\n`;

interface Connection {
  cursor: string | null;
  send: (...chunks: string[]) => void;
  close: () => void;
}

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const stop of cleanup.splice(0)) stop();
  vi.useRealTimers();
  localStorage.clear();
});

function fixture() {
  vi.useFakeTimers();
  const events: Connection[] = [];
  const notifications: Connection[] = [];
  const eventIds: Array<string | undefined> = [];
  const notificationIds: Array<string | undefined> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const requests = String(input).endsWith('/notifications/events') ? notifications : events;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const close = () => controller.close();
        init?.signal?.addEventListener('abort', close, { once: true });
        requests.push({
          cursor: new Headers(init?.headers).get('Last-Event-ID'),
          send: (...chunks) => {
            for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
          },
          close: () => {
            init?.signal?.removeEventListener('abort', close);
            close();
          },
        });
      },
    });
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
  };
  const transport = new BrowserTransport(fetchImpl);
  const subscribe = () => {
    const stop = transport.subscribeEvents({
      onEvent: (_, id) => eventIds.push(id),
      onNotification: (_, id) => notificationIds.push(id),
    });
    cleanup.push(stop);
    return stop;
  };
  return { transport, subscribe, events, notifications, eventIds, notificationIds };
}

describe('BrowserTransport SSE replay cursors', () => {
  it('dedupes overlaps before transcript and notification delivery without rewinding either cursor', async () => {
    const { transport, subscribe, events, notifications, eventIds, notificationIds } = fixture();
    const stop = subscribe();
    expect(events[0]!.cursor).toBeNull();
    expect(notifications[0]!.cursor).toBeNull();
    events[0]!.send(event('shared') + event('e2') + event('shared'));
    notifications[0]!.send(notification('shared') + notification('n2') + notification('shared'));
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.lastEventId).toBe('e2');

    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(events[1]!.cursor).toBe('e2');
    expect(notifications[1]!.cursor).toBe('n2');
    events[1]!.send(event('e2') + event('e3') + event('shared'));
    notifications[1]!.send(notification('n2') + notification('n3') + notification('shared'));
    await vi.advanceTimersByTimeAsync(0);
    stop();

    subscribe();
    expect(events[2]!.cursor).toBe('e3');
    expect(notifications[2]!.cursor).toBe('n3');
    events[2]!.send(event('shared') + event('e3'));
    notifications[2]!.send(notification('shared') + notification('n3'));
    await vi.advanceTimersByTimeAsync(0);
    expect(eventIds).toEqual(['shared', 'e2', 'e3']);
    expect(notificationIds).toEqual(['shared', 'n2', 'n3']);
    expect(transport.lastEventId).toBe('e3');
  });

  it('reassembles split CRLF and requests a truncated frame again after EOF', async () => {
    const { subscribe, events, eventIds } = fixture();
    subscribe();
    events[0]!.send('id: complete\r', '\ndata: ' + transcript + '\r', '\n\r', '\n',
      event('complete'), 'id: partial\ndata: ' + transcript + '\n');
    events[0]!.close();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(eventIds).toEqual(['complete']);
    expect(events[1]!.cursor).toBe('complete');
    events[1]!.send(event('partial') + event('partial'));
    await vi.advanceTimersByTimeAsync(0);
    expect(eventIds).toEqual(['complete', 'partial']);
  });

  it('delivers ID-less events, ignores invalid IDs and honors explicit empty-ID resets', async () => {
    const { transport, subscribe, events, eventIds } = fixture();
    subscribe();
    events[0]!.send(event('previous'), `data: ${transcript}\n\ndata: ${transcript}\n\n`, event('a\0b'));
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.lastEventId).toBe('previous');
    expect(eventIds).toEqual(['previous', undefined, undefined, undefined]);
    events[0]!.send('id:\n\n');
    await vi.advanceTimersByTimeAsync(0);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(events[1]!.cursor).toBeNull();
    expect(transport.lastEventId).toBeUndefined();
  });

  it('isolates the two replay windows on account changes', async () => {
    const { transport, subscribe, events, notifications, eventIds, notificationIds } = fixture();
    saveBrowserAccounts(['one', 'two'].map((id) => ({
      id, gatewayUrl: 'https://remote.example.com', label: id, deviceId: id, pairedAt: 1,
    })));
    saveLastAccountId('one');
    await transport.init();
    const stop = subscribe();
    events[0]!.send(event('e1'));
    notifications[0]!.send(notification('n1'));
    await vi.advanceTimersByTimeAsync(0);
    stop();
    await transport.switchAccount('two');
    subscribe();
    expect(events[1]!.cursor).toBeNull();
    expect(notifications[1]!.cursor).toBeNull();
    events[1]!.send(event('e1'));
    notifications[1]!.send(notification('n1'));
    await vi.advanceTimersByTimeAsync(0);
    expect(eventIds).toEqual(['e1', 'e1']);
    expect(notificationIds).toEqual(['n1', 'n1']);
  });

  it('bounds each FIFO window to 256 IDs and admits an evicted ID again', () => {
    const cursor = new SseReplayCursor();
    for (let i = 0; i < 257; i++) expect(cursor.accept(String(i))).toBe(true);
    expect(cursor.accept('1')).toBe(false);
    expect(cursor.accept('256')).toBe(false);
    expect(cursor.lastEventId).toBe('256');
    expect(cursor.accept('0')).toBe(true);
  });
});
