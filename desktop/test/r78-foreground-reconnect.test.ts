import { describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { HostBridge } from '../src/main/host-bridge.js';
import { TailcatManager } from '../src/main/tailcat.js';
import type { CredentialStore } from '../src/main/credential-store.js';

function makeStore(accountOverrides: Record<string, unknown> = {}): CredentialStore {
  return {
    getCredentials: vi.fn(async () => ({
      account: {
        id: 'acct-r78',
        gatewayUrl: 'http://127.0.0.1:4199',
        deviceId: 'dev-1',
        label: 'Local',
        pairedAt: 1,
        preferTailcat: false,
        ...accountOverrides,
      },
      token: 'tok-test',
    })),
  } as unknown as CredentialStore;
}

describe('r78 Desktop fast foreground/wake reconnect', () => {
  it('HostBridge.restartStreams wakes a sleeping backoff stream immediately', async () => {
    let attempts = 0;
    let signalSleepStarted!: () => void;
    const sleepStarted = new Promise<void>((resolve) => {
      signalSleepStarted = resolve;
    });
    let signalOpened!: () => void;
    const opened = new Promise<void>((resolve) => {
      signalOpened = resolve;
    });

    const mockFetch = vi.fn(async (_url, init?: RequestInit) => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('simulated drop');
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(':ping\n\n'));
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
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as unknown as typeof fetch;

    const bridge = new HostBridge({
      store: makeStore(),
      platform: 'darwin',
      clientDeviceId: 'cli-1',
      fetchImpl: mockFetch,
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
      onConnectionChange: (st) => {
        if (st.stream === 'events' && st.state === 'open') {
          signalOpened();
        }
      },
    });

    const startedAt = Date.now();
    bridge.ensureStream('events');
    await sleepStarted;
    bridge.restartStreams();
    await Promise.race([
      opened,
      new Promise<void>((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for restart wake')), 1000)),
    ]);
    bridge.stopAllStreams();

    expect(attempts).toBe(2);
    expect(Date.now() - startedAt).toBeLessThan(800);
  });

  it('HostBridge.setForeground(true) restarts a stale /events stream', async () => {
    const urls: string[] = [];
    let eventsOpenCount = 0;
    const mockFetch = vi.fn(async (url, init?: RequestInit) => {
      const s = String(url);
      urls.push(s);
      if (s.includes('/events') && !s.includes('/notifications/events')) {
        eventsOpenCount += 1;
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(':ping\n\n'));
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
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as unknown as typeof fetch;

    const bridge = new HostBridge({
      store: makeStore(),
      platform: 'darwin',
      clientDeviceId: 'cli-1',
      fetchImpl: mockFetch,
      sleepFn: () => new Promise<void>(() => {}),
    });

    vi.useFakeTimers();
    try {
      bridge.ensureStream('events');
      bridge.ensureStream('notifications');
      await vi.advanceTimersByTimeAsync(20);
      expect(eventsOpenCount).toBe(1);

      bridge.setForeground(false);
      await vi.advanceTimersByTimeAsync(25_000);
      bridge.setForeground(true);
      await vi.advanceTimersByTimeAsync(20);

      expect(eventsOpenCount).toBeGreaterThanOrEqual(2);
      expect(urls.filter((u) => u.includes('/notifications/events')).length).toBeGreaterThanOrEqual(3);
    } finally {
      bridge.stopAllStreams();
      vi.useRealTimers();
    }
  });

  it('HostBridge falls back from stalled primary Tailcat URL to fallbackUrl on header timeout', async () => {
    vi.useFakeTimers();
    const seenUrls: string[] = [];
    let signalFallbackOpened!: () => void;
    const fallbackOpened = new Promise<void>((resolve) => {
      signalFallbackOpened = resolve;
    });

    const mockFetch = vi.fn(async (url, init?: RequestInit) => {
      const s = String(url);
      seenUrls.push(s);
      if (s.startsWith('http://127.0.0.1:45999')) {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(':ping\n\n'));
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
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as unknown as typeof fetch;

    const bridge = new HostBridge({
      store: makeStore({ preferTailcat: true, gatewayUrl: 'https://host.example.com' }),
      platform: 'darwin',
      clientDeviceId: 'cli-1',
      getTailcatBaseUrl: () => 'http://127.0.0.1:45999',
      fetchImpl: mockFetch,
      sleepFn: () => new Promise<void>(() => {}),
      onConnectionChange: (st) => {
        if (st.stream === 'events' && st.state === 'open') {
          signalFallbackOpened();
        }
      },
    });

    try {
      bridge.ensureStream('events');
      await vi.advanceTimersByTimeAsync(5_100);
      await fallbackOpened;

      expect(seenUrls[0]).toContain('http://127.0.0.1:45999/events');
      expect(seenUrls[1]).toContain('https://host.example.com/events');
    } finally {
      bridge.stopAllStreams();
      vi.useRealTimers();
    }
  });

  it('TailcatManager.ensureHealthyOnWake probes /health and restarts forward tunnel on failure', async () => {
    const fetchMock = vi.fn(async () => new Response('fail', { status: 503 })) as unknown as typeof fetch;
    const manager = new TailcatManager({
      binaryPath: '/nonexistent/rokbot-tailcat',
      stateDir: path.join(os.tmpdir(), `rokbot-tc-r78-${Date.now()}`),
      enabled: true,
      fetchImpl: fetchMock,
    });

    // Inject active running state to verify health probe failure triggers startForward().
    const priv = manager as unknown as {
      activeLink: string | null;
      localUrl: string | null;
      state: string;
      proc: object | null;
      startForward: (link: string, waitMs?: number) => Promise<string | null>;
    };
    priv.activeLink = 'tailcat://connect/tcExampleAddress123456789012345678901234?port=8000';
    priv.localUrl = 'http://127.0.0.1:46001';
    priv.state = 'running';
    priv.proc = {};
    const startForwardSpy = vi.fn(async () => 'http://127.0.0.1:46002');
    priv.startForward = startForwardSpy;

    const ok = await manager.ensureHealthyOnWake(500);
    expect(ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:46001/health',
      expect.objectContaining({
        method: 'GET',
        headers: { Connection: 'close' },
      }),
    );
    expect(startForwardSpy).toHaveBeenCalledTimes(1);
  });

  it('HostBridge.setForeground(true) keeps a healthy /events stream open after >= 35s unfocused', async () => {
    let eventsOpenCount = 0;
    const mockFetch = vi.fn(async (url, init?: RequestInit) => {
      const s = String(url);
      if (s.includes('/events') && !s.includes('/notifications/events')) {
        eventsOpenCount += 1;
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const enc = new TextEncoder();
          controller.enqueue(enc.encode(':ping\n\n'));
          const iv = setInterval(() => {
            try {
              controller.enqueue(enc.encode(':ping\n\n'));
            } catch {
              clearInterval(iv);
            }
          }, 10_000);
          init?.signal?.addEventListener('abort', () => {
            clearInterval(iv);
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
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as unknown as typeof fetch;

    const bridge = new HostBridge({
      store: makeStore(),
      platform: 'darwin',
      clientDeviceId: 'cli-1',
      fetchImpl: mockFetch,
      sleepFn: () => new Promise<void>(() => {}),
    });

    vi.useFakeTimers();
    try {
      bridge.ensureStream('events');
      bridge.ensureStream('notifications');
      await vi.advanceTimersByTimeAsync(20);
      expect(eventsOpenCount).toBe(1);
      expect(bridge.isEventsStreamHealthy(20_000)).toBe(true);

      bridge.setForeground(false);
      await vi.advanceTimersByTimeAsync(35_000);
      bridge.setForeground(true);
      await vi.advanceTimersByTimeAsync(20);

      expect(eventsOpenCount).toBe(1);
      expect(bridge.isEventsStreamHealthy(20_000)).toBe(true);
    } finally {
      bridge.stopAllStreams();
      vi.useRealTimers();
    }
  });

  it('HostBridge.ensureStream re-emits open state when healthy and restarts immediately when not open', async () => {
    const connStates: Array<{ stream: string; state: string }> = [];
    let attempt = 0;
    let releaseSleep!: () => void;

    const mockFetch = vi.fn(async (_url, init?: RequestInit) => {
      attempt += 1;
      if (attempt === 2) {
        throw new Error('temporary drop');
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(':ping\n\n'));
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
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as unknown as typeof fetch;

    const bridge = new HostBridge({
      store: makeStore(),
      platform: 'darwin',
      clientDeviceId: 'cli-1',
      fetchImpl: mockFetch,
      sleepFn: (_ms, signal) =>
        new Promise<void>((resolve) => {
          releaseSleep = resolve;
          signal.addEventListener('abort', () => resolve(), { once: true });
        }),
      onConnectionChange: (st) => {
        if (st.stream === 'events') connStates.push({ stream: st.stream, state: st.state });
      },
    });

    const waitFor = async (pred: () => boolean, label: string) => {
      const deadline = Date.now() + 1000;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    try {
      // 1. Open stream -> calling ensureStream('events') re-emits cached 'open' without restarting
      bridge.ensureStream('events');
      await waitFor(() => bridge.isEventsStreamHealthy(20_000), 'initial open');
      const opensBefore = connStates.filter((s) => s.state === 'open').length;
      bridge.ensureStream('events');
      expect(connStates.filter((s) => s.state === 'open').length).toBe(opensBefore + 1);
      expect(attempt).toBe(1);

      // 2. Force drop -> attempt 2 throws and enters sleep; calling ensureStream('events') wakes and opens attempt 3
      bridge.restartStreams();
      await waitFor(() => attempt === 2 && typeof releaseSleep === 'function', 'backoff sleep');
      bridge.ensureStream('events');
      await waitFor(() => attempt === 3 && bridge.isEventsStreamHealthy(20_000), 'recovered open');
      expect(attempt).toBe(3);
    } finally {
      bridge.stopAllStreams();
    }
  });
});
