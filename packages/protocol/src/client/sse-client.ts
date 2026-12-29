import { parseHostSseEnvelope, type HostSseEnvelope } from '../schemas/events.js';

export interface SseFrame {
  id?: string;
  event?: string;
  data: string;
  retry?: number;
}

// Host replay is capped at 150 events or 100 notifications per stream.
const MAX_RECENT_EVENT_IDS = 256;

/** A single stream's resume point. IDs are opaque, so an overlap must never rewind it. */
export class SseReplayCursor {
  private readonly seen: Set<string>;
  private current?: string;

  constructor(previous?: SseReplayCursor) {
    this.seen = new Set(previous?.seen);
    this.current = previous?.current;
  }

  get lastEventId(): string | undefined {
    return this.current;
  }

  accept(id: string | undefined): boolean {
    if (id === undefined) return true;
    if (id === '') {
      this.current = undefined;
      this.seen.clear();
      return true;
    }
    if (this.seen.has(id)) return false;
    this.current = id;
    this.seen.add(id);
    if (this.seen.size > MAX_RECENT_EVENT_IDS) this.seen.delete(this.seen.values().next().value!);
    return true;
  }
}

export class SseHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'SseHttpError';
    this.status = status;
  }
}

export class SseSilenceTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`SSE stream silent for ${timeoutMs}ms`);
    this.name = 'SseSilenceTimeoutError';
  }
}

export interface SseStreamClientOptions {
  url: string;
  token?: string;
  channels?: string[];
  headers?: Record<string, string>;
  initialLastEventId?: string;
  /** Opt in to deduplication before raw and parsed callbacks, including across reconnects. */
  replayCursor?: SseReplayCursor;
  initialRetryMs?: number;
  maxRetryMs?: number;
  backoffFactor?: number;
  jitterRatio?: number;
  headerTimeoutMs?: number;
  silenceTimeoutMs?: number;
  healthyResetMs?: number;
  stopOnAuthError?: boolean;
  fetchImpl?: typeof fetch;
  sleepFn?: (ms: number, signal: AbortSignal) => Promise<void>;
  onOpen?: () => void;
  onFrame?: (frame: SseFrame) => void;
  onEvent?: (envelope: HostSseEnvelope, frame: SseFrame) => void;
  onError?: (error: unknown, attempt: number, nextDelayMs: number) => void;
  onClose?: () => void;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Cleanroom SSE client with Last-Event-ID tracking, retry directive support,
 * 45s silence watchdog, 60s healthy-reset, and exponential backoff reconnection.
 */
export class SseStreamClient {
  private readonly options: SseStreamClientOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepFn: (ms: number, signal: AbortSignal) => Promise<void>;
  private lastEventId: string | undefined;
  private baseRetryMs: number;
  private controller: AbortController | null = null;
  private attemptController: AbortController | null = null;
  private sleepController: AbortController | null = null;
  private reconnectRequested = false;
  private connected = false;
  private _lastActivityAt = 0;
  private loopPromise: Promise<void> | null = null;

  constructor(options: SseStreamClientOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.lastEventId = options.replayCursor?.lastEventId ?? options.initialLastEventId;
    if (this.lastEventId) options.replayCursor?.accept(this.lastEventId);
    this.baseRetryMs = options.initialRetryMs ?? 1000;
  }

  get currentLastEventId(): string | undefined {
    return this.lastEventId;
  }

  get isRunning(): boolean {
    return this.controller !== null && !this.controller.signal.aborted;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  get lastActivityAt(): number {
    return this._lastActivityAt;
  }

  setHeaders(headers: Record<string, string>): void {
    this.options.headers = { ...headers };
  }

  start(): Promise<void> {
    if (this.loopPromise) return this.loopPromise;
    this.controller = new AbortController();
    this.loopPromise = this.runLoop(this.controller.signal).finally(() => {
      this.connected = false;
      this.options.onClose?.();
    });
    return this.loopPromise;
  }

  stop(): void {
    this.reconnectRequested = false;
    this.connected = false;
    this.controller?.abort();
    this.attemptController?.abort();
    this.sleepController?.abort();
  }

  triggerReconnect(): void {
    this.reconnectRequested = true;
    this.attemptController?.abort();
    this.sleepController?.abort();
  }

  triggerReconnectIfStale(maxIdleMs = 20_000): boolean {
    if (!this.connected || this._lastActivityAt === 0 || Date.now() - this._lastActivityAt >= maxIdleMs) {
      this.triggerReconnect();
      return true;
    }
    return false;
  }

  private buildRequestUrl(): string {
    const url = new URL(this.options.url);
    if (this.options.channels && this.options.channels.length > 0) {
      url.searchParams.set('channels', this.options.channels.join(','));
    }
    return url.toString();
  }

  computeBackoffMs(attempt: number): number {
    const factor = this.options.backoffFactor ?? 2;
    const maxRetry = this.options.maxRetryMs ?? 30_000;
    const raw = Math.min(maxRetry, this.baseRetryMs * Math.pow(factor, Math.max(0, attempt - 1)));
    const jitterRatio = this.options.jitterRatio ?? 0.2;
    if (jitterRatio <= 0) return Math.round(raw);
    const delta = raw * jitterRatio;
    const jittered = raw - delta + Math.random() * (delta * 2);
    return Math.max(0, Math.min(maxRetry, Math.round(jittered)));
  }

  private async runLoop(signal: AbortSignal): Promise<void> {
    let attempt = 0;
    const healthyResetMs = this.options.healthyResetMs ?? 60_000;
    const headerTimeoutMs = this.options.headerTimeoutMs ?? 10_000;

    const awaitSleep = async (ms: number): Promise<void> => {
      const sleepCtrl = new AbortController();
      this.sleepController = sleepCtrl;
      const onOuterAbort = () => sleepCtrl.abort();
      signal.addEventListener('abort', onOuterAbort, { once: true });
      try {
        await this.sleepFn(ms, sleepCtrl.signal);
      } finally {
        signal.removeEventListener('abort', onOuterAbort);
        if (this.sleepController === sleepCtrl) {
          this.sleepController = null;
        }
      }
    };

    while (!signal.aborted) {
      let openedAt = 0;
      let headerTimer: ReturnType<typeof setTimeout> | null = null;
      let headerTimedOut = false;
      const attemptCtrl = new AbortController();
      this.attemptController = attemptCtrl;
      const onStop = () => attemptCtrl.abort();
      signal.addEventListener('abort', onStop, { once: true });

      try {
        const headers: Record<string, string> = {
          Accept: 'text/event-stream',
          'Cache-Control': 'no-cache',
          ...(this.options.headers ?? {}),
        };
        if (this.options.token) {
          headers.Authorization = `Bearer ${this.options.token}`;
        }
        if (this.lastEventId) {
          headers['Last-Event-ID'] = this.lastEventId;
        }

        if (headerTimeoutMs > 0 && Number.isFinite(headerTimeoutMs)) {
          headerTimer = setTimeout(() => {
            headerTimedOut = true;
            attemptCtrl.abort();
          }, headerTimeoutMs);
        }

        let res: Response;
        try {
          res = await this.fetchImpl(this.buildRequestUrl(), {
            method: 'GET',
            headers,
            signal: attemptCtrl.signal,
          });
        } catch (fetchErr) {
          if (headerTimedOut && !signal.aborted && !this.reconnectRequested) {
            throw new Error(`SSE header timeout after ${headerTimeoutMs}ms`);
          }
          throw fetchErr;
        } finally {
          if (headerTimer) {
            clearTimeout(headerTimer);
            headerTimer = null;
          }
        }

        if (!res.ok) {
          throw new SseHttpError(res.status, `SSE request failed with HTTP ${res.status}`);
        }
        if (!res.body) {
          throw new Error('SSE response has no body stream');
        }

        openedAt = Date.now();
        this.connected = true;
        this._lastActivityAt = openedAt;
        this.options.onOpen?.();
        await this.consumeStream(res.body, attemptCtrl.signal);
        if (Date.now() - openedAt >= healthyResetMs) {
          attempt = 0;
        }
      } catch (err) {
        if (signal.aborted) break;
        if (this.reconnectRequested) {
          this.reconnectRequested = false;
          attempt = 0;
          continue;
        }
        if (
          err instanceof SseHttpError &&
          (err.status === 401 || err.status === 403) &&
          this.options.stopOnAuthError !== false
        ) {
          this.options.onError?.(err, attempt + 1, 0);
          break;
        }
        if (openedAt > 0 && Date.now() - openedAt >= healthyResetMs) {
          attempt = 0;
        }
        attempt += 1;
        const delayMs = this.computeBackoffMs(attempt);
        this.options.onError?.(err, attempt, delayMs);
        await awaitSleep(delayMs);
        if (this.reconnectRequested && !signal.aborted) {
          this.reconnectRequested = false;
          attempt = 0;
        }
        continue;
      } finally {
        if (headerTimer) {
          clearTimeout(headerTimer);
          headerTimer = null;
        }
        this.connected = false;
        signal.removeEventListener('abort', onStop);
        if (this.attemptController === attemptCtrl) {
          this.attemptController = null;
        }
      }

      if (signal.aborted) break;
      if (this.reconnectRequested) {
        this.reconnectRequested = false;
        attempt = 0;
        continue;
      }
      attempt += 1;
      const delayMs = this.computeBackoffMs(attempt);
      await awaitSleep(delayMs);
      if (this.reconnectRequested && !signal.aborted) {
        this.reconnectRequested = false;
        attempt = 0;
      }
    }
  }

  private async consumeStream(body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const silenceTimeoutMs = this.options.silenceTimeoutMs ?? 45_000;
    let buffer = '';
    let endedWithCr = false;

    let currentEvent: string | undefined;
    let currentData: string[] = [];
    let currentId: string | undefined;
    let currentRetry: number | undefined;
    let silenceTimer: ReturnType<typeof setTimeout> | null = null;
    let silenceTimedOut = false;

    const resetSilenceTimer = () => {
      if (silenceTimer) clearTimeout(silenceTimer);
      if (silenceTimeoutMs > 0 && Number.isFinite(silenceTimeoutMs)) {
        silenceTimer = setTimeout(() => {
          silenceTimedOut = true;
          this.attemptController?.abort();
        }, silenceTimeoutMs);
      }
    };

    const dispatch = () => {
      if (currentData.length === 0 && currentEvent === undefined &&
          currentRetry === undefined && currentId === undefined) {
        return;
      }
      const accepted = this.options.replayCursor?.accept(currentId) ?? true;
      if (accepted && currentId !== undefined) {
        this.lastEventId = currentId || undefined;
      }
      if (currentRetry !== undefined) {
        this.baseRetryMs = currentRetry;
      }
      if (accepted && currentData.length > 0) {
        const frame: SseFrame = {
          ...(currentId !== undefined ? { id: currentId } : {}),
          ...(currentEvent !== undefined ? { event: currentEvent } : {}),
          ...(currentRetry !== undefined ? { retry: currentRetry } : {}),
          data: currentData.join('\n'),
        };
        this.options.onFrame?.(frame);
        if (this.options.onEvent) {
          try {
            const rawJson = JSON.parse(frame.data);
            const parsed = parseHostSseEnvelope(rawJson, frame.event);
            if (parsed) {
              this.options.onEvent(parsed, frame);
            }
          } catch {
            // Non-JSON frames are still forwarded via onFrame.
          }
        }
      }
      currentEvent = undefined;
      currentData = [];
      currentId = undefined;
      currentRetry = undefined;
    };

    resetSilenceTimer();

    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done || signal.aborted) {
          break;
        }
        resetSilenceTimer();
        this._lastActivityAt = Date.now();
        const chunk = decoder.decode(value, { stream: true });
        if (!chunk) continue;
        // A CRLF split across reads is one separator, not an empty dispatch
        // between the id and data lines of a single frame.
        buffer += endedWithCr && chunk.startsWith('\n') ? chunk.slice(1) : chunk;
        endedWithCr = chunk.endsWith('\r');

        let newlineIdx: number;
        while ((newlineIdx = buffer.search(/\r\n|\r|\n/)) !== -1) {
          const line = buffer.slice(0, newlineIdx);
          const sepLen = buffer.slice(newlineIdx).startsWith('\r\n') ? 2 : 1;
          buffer = buffer.slice(newlineIdx + sepLen);

          if (line === '') {
            dispatch();
            continue;
          }
          if (line.startsWith(':')) {
            continue;
          }
          const colonIdx = line.indexOf(':');
          const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
          let val = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
          if (val.startsWith(' ')) {
            val = val.slice(1);
          }

          if (field === 'event') {
            currentEvent = val;
          } else if (field === 'data') {
            currentData.push(val);
          } else if (field === 'id' && !val.includes('\0')) {
            currentId = val;
          } else if (field === 'retry' && /^\d+$/.test(val)) {
            currentRetry = Number(val);
          }
        }
      }
      if (silenceTimedOut) {
        throw new SseSilenceTimeoutError(silenceTimeoutMs);
      }
      // Only a blank line commits a resumable frame. Keep legacy EOF delivery
      // for callers that do not opt into a replay cursor.
      if (!signal.aborted && !this.options.replayCursor) dispatch();
    } finally {
      if (silenceTimer) clearTimeout(silenceTimer);
      reader.releaseLock();
    }
  }
}
