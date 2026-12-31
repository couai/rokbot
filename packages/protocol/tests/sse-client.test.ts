import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SSE_MAX_BUFFER_CHARS,
  GOLDEN_SSE_EVENTS,
  SseBufferLimitError,
  SseHttpError,
  SseSilenceTimeoutError,
  SseStreamClient,
  type SseFrame,
} from '../src/index.js';

function streamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(encoder.encode(c));
      }
      controller.close();
    },
  });
}

describe('SseStreamClient', () => {
  it('parses frames, updates Last-Event-ID & retry, and reconnects with exponential backoff', async () => {
    const seenHeaders: Array<Record<string, string>> = [];
    const seenUrls: string[] = [];
    const frames: SseFrame[] = [];
    const envelopes: unknown[] = [];
    const sleeps: number[] = [];

    let callCount = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      callCount += 1;
      seenUrls.push(String(input));
      const hdrs: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        hdrs[k.toLowerCase()] = v;
      });
      seenHeaders.push(hdrs);

      if (callCount === 1) {
        const ev1 = JSON.stringify(GOLDEN_SSE_EVENTS[0]);
        const ev2 = JSON.stringify(GOLDEN_SSE_EVENTS[2]);
        return new Response(
          streamFromChunks([
            'retry: 500\n\n',
            ':ping\n\n',
            `id: ev-1\ndata: ${ev1}\n\n`,
            `id: ev-2\ndata: ${ev2.slice(0, 20)}\n`,
            `data: ${ev2.slice(20)}\n\n`.replace('\n\n', '\n\n'),
          ]),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        );
      }
      if (callCount === 2) {
        throw new Error('simulated network drop');
      }
      const ev3 = JSON.stringify(GOLDEN_SSE_EVENTS[3]);
      return new Response(
        streamFromChunks([`id: ev-3\ndata: ${ev3}\n\n`]),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    };

    const client = new SseStreamClient({
      url: 'http://127.0.0.1:18080/events',
      token: 'tok-sse',
      channels: ['agents', 'transcript'],
      initialRetryMs: 1000,
      maxRetryMs: 10_000,
      jitterRatio: 0,
      fetchImpl,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      onFrame: (f) => {
        frames.push(f);
      },
      onEvent: (env) => {
        envelopes.push(env);
        if (envelopes.length >= 2 && callCount >= 3) {
          client.stop();
        }
      },
    });

    await client.start();

    expect(seenUrls[0]).toContain('channels=agents%2Ctranscript');
    expect(seenHeaders[0]?.authorization).toBe('Bearer tok-sse');
    expect(seenHeaders[0]?.['last-event-id']).toBeUndefined();
    expect(seenHeaders[1]?.['last-event-id']).toBe('ev-2');
    expect(seenHeaders[2]?.['last-event-id']).toBe('ev-2');
    expect(client.currentLastEventId).toBe('ev-3');

    // After retry: 500, attempt 1 = 500ms, attempt 2 = 1000ms
    expect(sleeps).toEqual([500, 1000]);
    expect(frames.length).toBeGreaterThanOrEqual(2);
    expect(envelopes.length).toBeGreaterThanOrEqual(2);
  });

  it('stops on 401 auth errors when stopOnAuthError is enabled', async () => {
    const errors: unknown[] = [];
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });

    const client = new SseStreamClient({
      url: 'http://127.0.0.1:18080/events',
      fetchImpl,
      onError: (err) => errors.push(err),
    });

    await client.start();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(SseHttpError);
  });

  it('reconnects when silenceTimeoutMs expires without heartbeats', async () => {
    const errors: unknown[] = [];
    let attempt = 0;

    const fetchImpl: typeof fetch = async (_input, init) => {
      attempt += 1;
      if (attempt === 1) {
        const stalledStream = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener('abort', () => {
              try {
                controller.close();
              } catch {}
            });
          },
        });
        return new Response(stalledStream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return new Response(
        streamFromChunks([`id: ev-recovered\ndata: ${JSON.stringify(GOLDEN_SSE_EVENTS[0])}\n\n`]),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    };

    const client = new SseStreamClient({
      url: 'http://127.0.0.1:18080/events',
      silenceTimeoutMs: 30,
      initialRetryMs: 5,
      jitterRatio: 0,
      fetchImpl,
      onError: (err) => errors.push(err),
      onEvent: () => {
        client.stop();
      },
    });

    await client.start();
    expect(attempt).toBe(2);
    expect(errors.length).toBeGreaterThanOrEqual(1);
  });

  it('wakes an active backoff sleep immediately on triggerReconnect without emitting onError', async () => {
    const errors: unknown[] = [];
    let attempt = 0;
    let signalSleepStarted!: () => void;
    const sleepStarted = new Promise<void>((resolve) => {
      signalSleepStarted = resolve;
    });

    const fetchImpl: typeof fetch = async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('temporary failure');
      }
      return new Response(
        streamFromChunks([`id: ev-woken\ndata: ${JSON.stringify(GOLDEN_SSE_EVENTS[0])}\n\n`]),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    };

    const client = new SseStreamClient({
      url: 'http://127.0.0.1:18080/events',
      initialRetryMs: 30_000,
      maxRetryMs: 30_000,
      jitterRatio: 0,
      fetchImpl,
      sleepFn: async (ms, signal) => {
        signalSleepStarted();
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, ms);
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              resolve();
            },
            { once: true },
          );
        });
      },
      onError: (err) => errors.push(err),
      onEvent: () => {
        client.stop();
      },
    });

    const startedAt = Date.now();
    const runPromise = client.start();
    await sleepStarted;
    client.triggerReconnect();
    await runPromise;

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(attempt).toBe(2);
    // Only the initial real failure should have emitted onError, never the manual wake.
    expect(errors).toHaveLength(1);
  });

  it('aborts stalled fetch headers on headerTimeoutMs and updates headers via setHeaders()', async () => {
    const seenForeground: Array<string | null> = [];
    let attempt = 0;

    const fetchImpl: typeof fetch = async (_input, init) => {
      attempt += 1;
      const hdrs = new Headers(init?.headers);
      seenForeground.push(hdrs.get('x-rokbot-foreground'));
      if (attempt === 1) {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      return new Response(
        streamFromChunks([`id: ev-hdr\ndata: ${JSON.stringify(GOLDEN_SSE_EVENTS[0])}\n\n`]),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    };

    const client = new SseStreamClient({
      url: 'http://127.0.0.1:18080/events',
      headers: { 'x-rokbot-foreground': '0' },
      headerTimeoutMs: 40,
      initialRetryMs: 5,
      jitterRatio: 0,
      fetchImpl,
      onEvent: () => {
        client.stop();
      },
    });

    client.setHeaders({ 'x-rokbot-foreground': '1' });
    await client.start();

    expect(attempt).toBe(2);
    expect(seenForeground).toEqual(['1', '1']);
  });

  it('handles split CRLF across chunks and mixed \\r\\n / \\r / \\n delimiters without spurious blank dispatches', async () => {
    const frames: SseFrame[] = [];
    const fetchImpl: typeof fetch = async () =>
      new Response(
        streamFromChunks([
          'id: f-1\r',
          '\ndata: line-1\r',
          '\ndata: line-2\r',
          '\n\r',
          '\nid: f-2\revent: custom\rdata: cr-only\r\r',
          'id: f-3\r\ndata: lf-only\n\n',
        ]),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );

    const client = new SseStreamClient({
      url: 'http://127.0.0.1:18080/events',
      fetchImpl,
      onFrame: (f) => {
        frames.push(f);
        if (frames.length >= 3) {
          client.stop();
        }
      },
    });

    await client.start();

    expect(frames).toEqual([
      { id: 'f-1', data: 'line-1\nline-2' },
      { id: 'f-2', event: 'custom', data: 'cr-only' },
      { id: 'f-3', data: 'lf-only' },
    ]);
  });

  it('scans large multi-line chunks in O(N) time', async () => {
    const lineCount = 50_000;
    const parts: string[] = [];
    for (let i = 0; i < lineCount; i++) {
      parts.push(`id: ev-${i}\ndata: {"n":${i}}\n\n`);
    }
    const bigChunk = parts.join('');
    const frames: SseFrame[] = [];

    const fetchImpl: typeof fetch = async () =>
      new Response(streamFromChunks([bigChunk]), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });

    const client = new SseStreamClient({
      url: 'http://127.0.0.1:18080/events',
      fetchImpl,
      onFrame: (f) => {
        frames.push(f);
        if (frames.length === lineCount) {
          client.stop();
        }
      },
    });

    const startedAt = Date.now();
    await client.start();
    const elapsedMs = Date.now() - startedAt;

    expect(frames).toHaveLength(lineCount);
    expect(frames[0]).toEqual({ id: 'ev-0', data: '{"n":0}' });
    expect(frames[lineCount - 1]).toEqual({ id: `ev-${lineCount - 1}`, data: `{"n":${lineCount - 1}}` });
    expect(elapsedMs).toBeLessThan(5_000);
  });

  it('rejects oversized un-delimited SSE streams and frames at the 16 MiB cap', async () => {
    // 1. Single un-delimited chunk exceeding DEFAULT_SSE_MAX_BUFFER_CHARS (16 MiB)
    const errors1: unknown[] = [];
    const oversizedChunk = 'x'.repeat(DEFAULT_SSE_MAX_BUFFER_CHARS + 1024);
    const client1 = new SseStreamClient({
      url: 'http://127.0.0.1:18080/events',
      fetchImpl: async () =>
        new Response(streamFromChunks([oversizedChunk]), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      onError: (err) => {
        errors1.push(err);
        client1.stop();
      },
    });
    await client1.start();
    expect(errors1).toHaveLength(1);
    expect(errors1[0]).toBeInstanceOf(SseBufferLimitError);

    // 2. Multi-chunk accumulation exceeding DEFAULT_SSE_MAX_BUFFER_CHARS without newline
    const errors2: unknown[] = [];
    const oneMib = 'y'.repeat(1024 * 1024);
    const chunks17 = Array.from({ length: 17 }, () => oneMib);
    const client2 = new SseStreamClient({
      url: 'http://127.0.0.1:18080/events',
      fetchImpl: async () =>
        new Response(streamFromChunks(chunks17), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      onError: (err) => {
        errors2.push(err);
        client2.stop();
      },
    });
    await client2.start();
    expect(errors2).toHaveLength(1);
    expect(errors2[0]).toBeInstanceOf(SseBufferLimitError);

    // 3. Multi-line frame with data: lines but no blank-line dispatch exceeding cap
    const errors3: unknown[] = [];
    const line64k = `data: ${'z'.repeat(64 * 1024)}\n`;
    const manyLines = Array.from({ length: 270 }, () => line64k);
    const client3 = new SseStreamClient({
      url: 'http://127.0.0.1:18080/events',
      fetchImpl: async () =>
        new Response(streamFromChunks(manyLines), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      onError: (err) => {
        errors3.push(err);
        client3.stop();
      },
    });
    await client3.start();
    expect(errors3).toHaveLength(1);
    expect(errors3[0]).toBeInstanceOf(SseBufferLimitError);
  });

  it('unwinds stalled read() promptly on silenceTimeout reconnect and stop() even when stream never settles on abort', async () => {
    // 1. silenceTimeout reconnect on a stalled stream whose read() never settles
    const errors: unknown[] = [];
    let attempt1 = 0;
    let cancel1 = 0;
    let release1 = 0;

    const client1 = new SseStreamClient({
      url: 'http://127.0.0.1:18080/events',
      silenceTimeoutMs: 30,
      initialRetryMs: 5,
      jitterRatio: 0,
      fetchImpl: async () => {
        attempt1 += 1;
        if (attempt1 === 1) {
          return {
            ok: true,
            status: 200,
            body: {
              getReader: () => ({
                read: () => new Promise<ReadableStreamReadResult<Uint8Array>>(() => {}),
                cancel: async () => {
                  cancel1 += 1;
                },
                releaseLock: () => {
                  release1 += 1;
                },
              }),
            },
          } as unknown as Response;
        }
        return new Response(
          streamFromChunks([`id: ev-stalled-recovered\ndata: ${JSON.stringify(GOLDEN_SSE_EVENTS[0])}\n\n`]),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        );
      },
      onError: (err) => errors.push(err),
      onEvent: () => {
        client1.stop();
      },
    });

    const silenceStartedAt = Date.now();
    await client1.start();
    expect(Date.now() - silenceStartedAt).toBeLessThan(1_000);
    expect(attempt1).toBe(2);
    expect(cancel1).toBe(1);
    expect(release1).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(SseSilenceTimeoutError);

    // 2. stop() on a stalled stream whose read() and cancel() never settle
    let cancel2 = 0;
    let release2 = 0;
    let closed2 = false;
    let signalOpened!: () => void;
    const opened2 = new Promise<void>((resolve) => {
      signalOpened = resolve;
    });

    const client2 = new SseStreamClient({
      url: 'http://127.0.0.1:18080/events',
      silenceTimeoutMs: 60_000,
      fetchImpl: async () =>
        ({
          ok: true,
          status: 200,
          body: {
            getReader: () => ({
              read: () => new Promise<ReadableStreamReadResult<Uint8Array>>(() => {}),
              cancel: () => {
                cancel2 += 1;
                return new Promise<void>(() => {});
              },
              releaseLock: () => {
                release2 += 1;
              },
            }),
          },
        }) as unknown as Response,
      onOpen: () => {
        signalOpened();
      },
      onClose: () => {
        closed2 = true;
      },
    });

    const runPromise = client2.start();
    await opened2;
    const stopStartedAt = Date.now();
    client2.stop();
    await runPromise;
    expect(Date.now() - stopStartedAt).toBeLessThan(1_000);
    expect(cancel2).toBe(1);
    expect(release2).toBe(1);
    expect(closed2).toBe(true);
  });
});
