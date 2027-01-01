import crypto from 'node:crypto';
import path from 'node:path';
import type {
  DesktopAccount,
  DesktopPairRequest,
  DesktopPlatform,
  HostConnectionState,
  HostEvent,
  HostRequest,
  HostResponse,
  HostRpcError,
  NetworkDiagnosticsReport,
} from '../shared/desktop-bridge.js';
import {
  canonicalizeGatewayUrl,
  generateAccountClientDeviceId,
  type CredentialStore,
} from './credential-store.js';

export const MAX_SSE_BUFFER_BYTES = 16 * 1024 * 1024;

export interface HostSseFrame {
  id?: string;
  event?: string;
  data: string;
  retry?: number;
}

import { isTailcatAddress, normalizeTailcatLink } from './tailcat.js';
import { VoiceWsProxy } from './voice-ws-proxy.js';

export interface ActiveHostTransportTarget {
  accountId: string;
  deviceId: string;
  baseUrl: string;
  fallbackBaseUrl?: string;
  token: string;
}

export interface HostBridgeOptions {
  store: CredentialStore;
  platform: DesktopPlatform;
  clientDeviceId: string;
  bundleId?: string;
  clientVersion?: string;
  fetchImpl?: typeof fetch;
  sleepFn?: (ms: number, signal: AbortSignal) => Promise<void>;
  onConnectionChange?: (state: HostConnectionState) => void;
  onEvent?: (stream: 'events' | 'notifications', event: HostEvent) => void;
  onAuthInvalid?: (accountId: string) => void;
  requiredEventChannels?: string[];
  /** Returns active Tailcat local loopback base URL (e.g. `http://127.0.0.1:54321`) when tunnel is ready. */
  getTailcatBaseUrl?: () => string | null;
  getTailcatStatus?: () => { enabled: boolean; state: string; localUrl?: string | null; path?: string | null };
  /** Starts a Tailcat forward tunnel before pairing a Tailcat-only Host; resolves ready local loopback URL. */
  startTailcatForward?: (link: string) => Promise<string | null>;
  /** Invoked when a Tailcat request stalls or fails and falls back to the direct Host origin. */
  onTailcatTransportFailure?: (reason: string) => void;
  /** Returns local Desktop embedded AGY proxy status for loopback fast-path routing. */
  getLocalAgyProxy?: () => { proxyUrl: string | null; machineId: string; hubOnline: boolean } | null;
  /** Returns stable localhost proxy URL fronting Tailcat/Host plugin UI routes across reconnects. */
  getStablePluginUiBaseUrl?: () => string | null;
}

function extractIpv4FromHost(h: string): [number, number, number, number] | null {
  const direct = parseIpv4Octets(h);
  if (direct) return direct;
  if (h.startsWith('::ffff:')) {
    const tail = h.slice('::ffff:'.length);
    const mapped = parseIpv4Octets(tail);
    if (mapped) return mapped;
    const hexPair = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hexPair) {
      const hi = parseInt(hexPair[1]!, 16);
      const lo = parseInt(hexPair[2]!, 16);
      return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
    }
  }
  return null;
}

export function isLoopbackOrigin(rawUrl: string): boolean {
  try {
    const h = unwrapHost(new URL(rawUrl).hostname);
    if (!h) return false;
    if (h === 'localhost' || h.endsWith('.localhost') || h === '::1') {
      return true;
    }
    const ipv4 = extractIpv4FromHost(h);
    return Boolean(ipv4 && ipv4[0] === 127);
  } catch {
    return false;
  }
}

function unwrapHost(rawHost: string): string {
  let h = rawHost.trim().toLowerCase();
  while (h.endsWith('.')) {
    h = h.slice(0, -1);
  }
  if (h.startsWith('[') && h.endsWith(']') && h.length >= 2) {
    h = h.slice(1, -1);
  }
  return h;
}

function isPrivateOrLoopbackIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function parseIpv4Octets(raw: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(raw);
  if (!m) return null;
  const nums = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as const;
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [nums[0], nums[1], nums[2], nums[3]];
}

export function isPrivateOrLoopbackOrigin(rawUrl: string): boolean {
  try {
    const h = unwrapHost(new URL(rawUrl).hostname);
    if (!h) return false;
    if (
      h === 'localhost' ||
      h.endsWith('.localhost') ||
      h === '::1' ||
      h === '0.0.0.0' ||
      h === '::' ||
      h.endsWith('.local') ||
      h.endsWith('.internal') ||
      h.endsWith('.lan')
    ) {
      return true;
    }
    const ipv4 = extractIpv4FromHost(h);
    if (ipv4) return isPrivateOrLoopbackIpv4(ipv4);
    if (h.includes(':')) {
      if (/^f[cd][0-9a-f]{0,2}:/.test(h)) return true;
      if (/^fe[89ab][0-9a-f]?:/.test(h)) return true;
      return false;
    }
    // Single-label internal hostnames (e.g. Docker service name `http://rokbot:18990`).
    return !h.includes('.');
  } catch {
    return false;
  }
}

export function resolveCanonicalDesktopGatewayUrl(
  enteredGatewayUrl: string,
  reportedGatewayUrl?: string | null,
  opts?: { isTailcatEntry?: boolean; hasExplicitPublicServer?: boolean },
): string {
  const entered = enteredGatewayUrl.trim().replace(/\/+$/, '');
  const rawReported = typeof reportedGatewayUrl === 'string' ? reportedGatewayUrl.trim() : '';
  if (!rawReported) return entered;

  let candidate: string;
  try {
    candidate = normalizeGatewayUrl(rawReported);
  } catch {
    return entered;
  }

  if (opts?.isTailcatEntry && !opts?.hasExplicitPublicServer) {
    return isLoopbackOrigin(candidate) ? entered : candidate;
  }

  try {
    const entUrl = new URL(entered);
    const repUrl = new URL(candidate);
    if (repUrl.protocol !== 'http:' && repUrl.protocol !== 'https:') return entered;
    if (entUrl.protocol !== 'http:' && entUrl.protocol !== 'https:') return candidate;

    const repLoopback = isLoopbackOrigin(candidate);
    const entLoopback = isLoopbackOrigin(entered);
    const repPrivate = isPrivateOrLoopbackOrigin(candidate);
    const entPrivate = isPrivateOrLoopbackOrigin(entered);
    const sameHost = unwrapHost(repUrl.hostname) === unwrapHost(entUrl.hostname);

    if (repLoopback && !entLoopback) return entered;
    if (repPrivate && !entPrivate) return entered;
    if (repPrivate && !entLoopback && !sameHost) return entered;
    if (entUrl.protocol === 'https:' && repUrl.protocol === 'http:') return entered;
    return candidate;
  } catch {
    return entered;
  }
}

export function normalizeGatewayUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('Gateway URL is required');
  }
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
  const u = new URL(withScheme);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`Unsupported gateway protocol: ${u.protocol}`);
  }
  return u.origin;
}

export class HostBridgeError extends Error implements HostRpcError {
  readonly status: number;
  readonly body?: unknown;

  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = 'HostBridgeError';
    this.status = status;
    this.body = body;
  }
}

export function buildRpcError(status: number, body: unknown, fallbackMessage: string): HostBridgeError {
  let message = fallbackMessage;
  if (body && typeof body === 'object') {
    const obj = body as Record<string, unknown>;
    if (typeof obj.error === 'string' && obj.error.trim()) {
      message = obj.error;
    } else if (obj.error && typeof obj.error === 'object') {
      const nested = (obj.error as Record<string, unknown>).error;
      if (typeof nested === 'string' && nested.trim()) {
        message = nested;
      }
    } else if (typeof obj.message === 'string' && obj.message.trim()) {
      message = obj.message;
    }
  }
  return new HostBridgeError(status, message, body);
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

function defaultClientKind(platform: DesktopPlatform): string {
  if (platform === 'darwin') return 'mac';
  if (platform === 'win32') return 'windows';
  return 'linux';
}

interface SseTarget {
  url: string;
  baseUrl: string;
  fallbackUrl?: string;
  fallbackBaseUrl?: string;
  token: string;
  accountId: string;
}

class ManagedSseStream {
  readonly stream: 'events' | 'notifications';
  private readonly getTarget: () => Promise<SseTarget | null>;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepFn: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly onEvent: (e: HostEvent) => void;
  private readonly onState: (s: HostConnectionState) => void;
  private readonly onUnauthorized: (accountId: string, baseUrl: string, token: string) => Promise<boolean> | boolean;
  private readonly extraHeaders: Record<string, string>;
  private lastEventId: string | undefined;
  private lastAccountId: string | undefined;
  private baseRetryMs = 1000;
  private readonly maxRetryMs = 30_000;
  private readonly silenceTimeoutMs = 45_000;
  private readonly healthyResetMs = 60_000;
  private readonly headerTimeoutMs: number;
  private controller: AbortController | null = null;
  private attemptController: AbortController | null = null;
  private sleepController: AbortController | null = null;
  private restartRequested = false;
  private restartGeneration = 0;
  private open = false;
  private lastActivityAt = 0;
  private running = false;

  constructor(opts: {
    stream: 'events' | 'notifications';
    extraHeaders?: Record<string, string>;
    getHeaders?: () => Record<string, string>;
    headerTimeoutMs?: number;
    getTarget: () => Promise<SseTarget | null>;
    fetchImpl: typeof fetch;
    sleepFn: (ms: number, signal: AbortSignal) => Promise<void>;
    onEvent: (e: HostEvent) => void;
    onState: (s: HostConnectionState) => void;
    onUnauthorized: (accountId: string, baseUrl: string, token: string) => Promise<boolean> | boolean;
  }) {
    this.stream = opts.stream;
    this.extraHeaders = opts.extraHeaders ?? {};
    this.getHeaders = opts.getHeaders ?? (() => ({}));
    this.headerTimeoutMs = opts.headerTimeoutMs ?? 8_000;
    this.getTarget = opts.getTarget;
    this.fetchImpl = opts.fetchImpl;
    this.sleepFn = opts.sleepFn;
    this.onEvent = opts.onEvent;
    this.onState = opts.onState;
    this.onUnauthorized = opts.onUnauthorized;
  }

  private readonly getHeaders: () => Record<string, string>;

  isRunning(): boolean {
    return this.running;
  }

  isOpen(): boolean {
    return this.open;
  }

  isStale(maxIdleMs = 20_000): boolean {
    return !this.open || this.lastActivityAt === 0 || Date.now() - this.lastActivityAt >= maxIdleMs;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.controller = new AbortController();
    void this.loop(this.controller.signal);
  }

  restart(): void {
    this.restartGeneration += 1;
    if (!this.running) {
      this.start();
      return;
    }
    this.restartRequested = true;
    this.attemptController?.abort();
    this.sleepController?.abort();
  }

  stop(): void {
    this.running = false;
    this.restartRequested = false;
    this.open = false;
    this.attemptController?.abort();
    this.sleepController?.abort();
    this.controller?.abort();
    this.controller = null;
    this.attemptController = null;
    this.sleepController = null;
    this.onState({ stream: this.stream, state: 'closed' });
  }

  private async fetchWithHeaderTimeout(
    url: string,
    headers: Record<string, string>,
    attemptSignal: AbortSignal,
    timeoutMs: number,
  ): Promise<{ res: Response; cleanup: () => void }> {
    if (timeoutMs <= 0 || !Number.isFinite(timeoutMs)) {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers,
        signal: attemptSignal,
      });
      return { res, cleanup: () => {} };
    }
    const fetchCtrl = new AbortController();
    let timedOut = false;
    const onAttemptAbort = () => fetchCtrl.abort();
    if (attemptSignal.aborted) {
      fetchCtrl.abort();
    } else {
      attemptSignal.addEventListener('abort', onAttemptAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      fetchCtrl.abort();
    }, timeoutMs);
    timer.unref?.();
    const cleanup = () => {
      clearTimeout(timer);
      attemptSignal.removeEventListener('abort', onAttemptAbort);
    };
    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers,
        signal: fetchCtrl.signal,
      });
      // Header received: stop the header timeout, but keep attemptSignal linked so restart()/stop() aborts the body stream!
      clearTimeout(timer);
      return { res, cleanup };
    } catch (err) {
      cleanup();
      if (timedOut && !attemptSignal.aborted) {
        throw new Error(`SSE header timeout after ${timeoutMs}ms`);
      }
      throw err;
    }
  }

  private async loop(outerSignal: AbortSignal): Promise<void> {
    let attempt = 0;
    try {
      while (!outerSignal.aborted) {
      this.restartRequested = false;
      const gen = this.restartGeneration;
      const target = await this.getTarget();
      if (outerSignal.aborted) break;
      if (this.restartRequested || gen !== this.restartGeneration) {
        this.restartRequested = false;
        attempt = 0;
        continue;
      }
      if (!target) {
        this.onState({ stream: this.stream, state: 'closed' });
        const sleepCtrl = new AbortController();
        this.sleepController = sleepCtrl;
        const onOuterSleepAbort = () => sleepCtrl.abort();
        outerSignal.addEventListener('abort', onOuterSleepAbort, { once: true });
        try {
          await this.sleepFn(1500, sleepCtrl.signal);
        } finally {
          outerSignal.removeEventListener('abort', onOuterSleepAbort);
          if (this.sleepController === sleepCtrl) {
            this.sleepController = null;
          }
        }
        if (this.restartRequested && !outerSignal.aborted) {
          this.restartRequested = false;
          attempt = 0;
        }
        continue;
      }
      if (this.lastAccountId && this.lastAccountId !== target.accountId) {
        this.lastEventId = undefined;
      }
      this.lastAccountId = target.accountId;

      this.attemptController = new AbortController();
      const attemptSignal = this.attemptController.signal;
      const onOuterAbort = () => this.attemptController?.abort();
      outerSignal.addEventListener('abort', onOuterAbort, { once: true });

      const openedAt = Date.now();
      let silenceTimer: ReturnType<typeof setTimeout> | null = null;
      let fetchCleanup: (() => void) | null = null;
      const resetSilenceTimer = () => {
        if (silenceTimer) clearTimeout(silenceTimer);
        silenceTimer = setTimeout(() => {
          this.attemptController?.abort();
        }, this.silenceTimeoutMs);
      };

      try {
        this.onState({ stream: this.stream, state: 'connecting' });
        const headers: Record<string, string> = {
          Accept: 'text/event-stream',
          Authorization: `Bearer ${target.token}`,
          'x-sand-slim-avatars': '1',
          ...this.extraHeaders,
          ...this.getHeaders(),
        };
        if (this.lastEventId) {
          headers['Last-Event-ID'] = this.lastEventId;
        }

        let res: Response;
        let usedBaseUrl = target.baseUrl;
        const primaryTimeoutMs = target.fallbackUrl
          ? Math.min(this.headerTimeoutMs, 5_000)
          : this.headerTimeoutMs;
        try {
          const opened = await this.fetchWithHeaderTimeout(target.url, headers, attemptSignal, primaryTimeoutMs);
          res = opened.res;
          fetchCleanup = opened.cleanup;
        } catch (primaryErr) {
          if (target.fallbackUrl && !attemptSignal.aborted) {
            usedBaseUrl = target.fallbackBaseUrl ?? target.baseUrl;
            const opened = await this.fetchWithHeaderTimeout(target.fallbackUrl, headers, attemptSignal, this.headerTimeoutMs);
            res = opened.res;
            fetchCleanup = opened.cleanup;
          } else {
            throw primaryErr;
          }
        }

        if (res.status === 401) {
          const confirmed = await this.onUnauthorized(target.accountId, usedBaseUrl, target.token);
          if (confirmed) {
            this.onState({ stream: this.stream, state: 'closed' });
            break;
          }
          throw new Error('SSE HTTP 401 (unconfirmed)');
        }
        if (!res.ok || !res.body) {
          throw new Error(`SSE HTTP ${res.status}`);
        }

        this.open = true;
        this.lastActivityAt = Date.now();
        this.onState({ stream: this.stream, state: 'open' });
        resetSilenceTimer();

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let curId: string | undefined;
        let curEvent: string | undefined;
        let curData: string[] = [];
        let curDataBytes = 0;

        const resetFrameBuffers = () => {
          buffer = '';
          curId = undefined;
          curEvent = undefined;
          curData = [];
          curDataBytes = 0;
        };

        const dispatchFrame = () => {
          if (curData.length === 0 && curId === undefined && curEvent === undefined) return;
          const dataStr = curData.join('\n');
          if (curId !== undefined) this.lastEventId = curId;
          if (dataStr) {
            try {
              const parsed = JSON.parse(dataStr) as Record<string, unknown>;
              const fallbackChannel =
                this.stream === 'events' && curEvent && curEvent !== 'message' ? curEvent : undefined;
              if (this.stream === 'events' && parsed && typeof parsed === 'object' && 'channel' in parsed) {
                this.onEvent({
                  id: curId,
                  channel: typeof parsed.channel === 'string' ? parsed.channel : fallbackChannel,
                  event: curEvent,
                  payload: parsed.payload,
                });
              } else {
                this.onEvent({
                  id: curId,
                  ...(fallbackChannel ? { channel: fallbackChannel } : {}),
                  event: curEvent,
                  payload: parsed,
                });
              }
            } catch {
              this.onEvent({ id: curId, event: curEvent, payload: dataStr });
            }
          }
          curId = undefined;
          curEvent = undefined;
          curData = [];
          curDataBytes = 0;
        };

        while (!attemptSignal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          this.lastActivityAt = Date.now();
          resetSilenceTimer();
          if (Date.now() - openedAt >= this.healthyResetMs) {
            attempt = 0;
          }
          buffer += decoder.decode(value, { stream: true });
          if (buffer.length + curDataBytes > MAX_SSE_BUFFER_BYTES) {
            resetFrameBuffers();
            this.attemptController?.abort();
            await reader.cancel().catch(() => undefined);
            break;
          }
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';

          let overflowed = false;
          for (const line of lines) {
            if (line === '') {
              dispatchFrame();
              continue;
            }
            if (line.startsWith(':')) {
              // Keepalive comment resets silence timer via read() above.
              continue;
            }
            const colon = line.indexOf(':');
            const field = colon === -1 ? line : line.slice(0, colon);
            let val = colon === -1 ? '' : line.slice(colon + 1);
            if (val.startsWith(' ')) val = val.slice(1);

            if (field === 'id' && !val.includes('\0')) {
              curId = val;
            } else if (field === 'event') {
              curEvent = val;
            } else if (field === 'data') {
              curDataBytes += val.length + (curData.length > 0 ? 1 : 0);
              if (buffer.length + curDataBytes > MAX_SSE_BUFFER_BYTES) {
                resetFrameBuffers();
                this.attemptController?.abort();
                overflowed = true;
                break;
              }
              curData.push(val);
            } else if (field === 'retry') {
              const ms = Number(val);
              if (Number.isInteger(ms) && ms > 0) {
                this.baseRetryMs = ms;
              }
            }
          }
          if (overflowed) {
            await reader.cancel().catch(() => undefined);
            break;
          }
        }
      } catch {
        // Reconnect below unless aborted by stop().
      } finally {
        if (silenceTimer) clearTimeout(silenceTimer);
        fetchCleanup?.();
        fetchCleanup = null;
        this.open = false;
        outerSignal.removeEventListener('abort', onOuterAbort);
        this.attemptController = null;
      }

      if (outerSignal.aborted) break;
      if (this.restartRequested) {
        this.restartRequested = false;
        attempt = 0;
        continue;
      }

      if (Date.now() - openedAt >= this.healthyResetMs) {
        attempt = 0;
      }
      const cap = Math.min(this.maxRetryMs, this.baseRetryMs * Math.pow(2, attempt));
      const delayMs = Math.max(100, Math.floor(Math.random() * cap));
      attempt += 1;
      this.onState({ stream: this.stream, state: 'connecting', retryInMs: delayMs });
      const sleepCtrl = new AbortController();
      this.sleepController = sleepCtrl;
      const onOuterSleepAbort = () => sleepCtrl.abort();
      outerSignal.addEventListener('abort', onOuterSleepAbort, { once: true });
      try {
        await this.sleepFn(delayMs, sleepCtrl.signal);
      } finally {
        outerSignal.removeEventListener('abort', onOuterSleepAbort);
        if (this.sleepController === sleepCtrl) {
          this.sleepController = null;
        }
      }
      if (this.restartRequested && !outerSignal.aborted) {
        this.restartRequested = false;
        attempt = 0;
      }
    }
    } finally {
      this.running = false;
    }
  }
}

/**
 * Main-process Host bridge: performs pairing, attaches Bearer tokens from `CredentialStore`,
 * proxies `/api/*` and `/local/*`, and owns SSE stream lifecycles.
 */
export class HostBridge {
  private readonly store: CredentialStore;
  private readonly platform: DesktopPlatform;
  private readonly clientDeviceId: string;
  private readonly bundleId: string;
  private readonly clientVersion: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepFn: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly onConnectionChange?: (state: HostConnectionState) => void;
  private readonly onEvent?: (stream: 'events' | 'notifications', event: HostEvent) => void;
  private readonly onAuthInvalid?: (accountId: string) => void;
  private readonly requiredEventChannels: string[];
  private readonly getTailcatBaseUrl?: () => string | null;
  private readonly getTailcatStatus?: () => { enabled: boolean; state: string; localUrl?: string | null; path?: string | null };
  private readonly startTailcatForward?: (link: string) => Promise<string | null>;
  private readonly onTailcatTransportFailure?: (reason: string) => void;
  private readonly getLocalAgyProxy?: () => { proxyUrl: string | null; machineId: string; hubOnline: boolean } | null;
  private readonly getStablePluginUiBaseUrl?: () => string | null;
  private readonly streams = new Map<'events' | 'notifications', ManagedSseStream>();
  private readonly streamStates = new Map<'events' | 'notifications', HostConnectionState>();
  private readonly inflightRequests = new Map<string, AbortController>();
  private static readonly MAX_VNC_TICKET_CACHE_ENTRIES = 128;
  private readonly vncTicketCache = new Map<string, string>();

  private setCachedVncTicket(key: string, ticket: string): void {
    if (this.vncTicketCache.has(key)) {
      this.vncTicketCache.delete(key);
    }
    this.vncTicketCache.set(key, ticket);
    while (this.vncTicketCache.size > HostBridge.MAX_VNC_TICKET_CACHE_ENTRIES) {
      const oldestKey = this.vncTicketCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.vncTicketCache.delete(oldestKey);
    }
  }

  private getCachedVncTicket(key: string): string | undefined {
    const ticket = this.vncTicketCache.get(key);
    if (ticket !== undefined) {
      this.vncTicketCache.delete(key);
      this.vncTicketCache.set(key, ticket);
    }
    return ticket;
  }

  private vncTicketCacheKey(accountId: string, normalizedOrigin: string, slot: string): string {
    return `${accountId}|${normalizedOrigin}|${slot}`;
  }

  clearVncTicketCache(): void {
    this.vncTicketCache.clear();
  }
  private readonly voiceWsProxy = new VoiceWsProxy();
  private subscribedChannels = new Set<string>();
  private foreground = true;
  private backgroundedAtMs = 0;
  private verifyingAuthAccountId: string | null = null;
  private verifyingAuthPromise: Promise<boolean> | null = null;

  constructor(options: HostBridgeOptions) {
    this.store = options.store;
    this.platform = options.platform;
    this.clientDeviceId = options.clientDeviceId;
    this.bundleId = options.bundleId ?? 'com.cosfoc.rokbot.desktop';
    this.clientVersion = options.clientVersion ?? '0.1.1';
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.onConnectionChange = options.onConnectionChange;
    this.onEvent = options.onEvent;
    this.onAuthInvalid = options.onAuthInvalid;
    this.requiredEventChannels = Array.isArray(options.requiredEventChannels)
      ? options.requiredEventChannels.filter(Boolean)
      : [];
    this.getTailcatBaseUrl = options.getTailcatBaseUrl;
    this.getTailcatStatus = options.getTailcatStatus;
    this.startTailcatForward = options.startTailcatForward;
    this.onTailcatTransportFailure = options.onTailcatTransportFailure;
    this.getLocalAgyProxy = options.getLocalAgyProxy;
    this.getStablePluginUiBaseUrl = options.getStablePluginUiBaseUrl;
  }

  private async confirmAuthInvalid(accountId: string, baseUrl: string, token: string): Promise<boolean> {
    if (this.verifyingAuthAccountId === accountId && this.verifyingAuthPromise) {
      return this.verifyingAuthPromise;
    }
    this.verifyingAuthAccountId = accountId;
    const run = (async (): Promise<boolean> => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 10_000);
      timer.unref?.();
      try {
        const checkRes = await this.fetchImpl(`${baseUrl.replace(/\/+$/, '')}/connect/status`, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            'x-rokbot-client': `rokbot-desktop/${this.clientVersion}`,
          },
          signal: ctrl.signal,
        });
        if (checkRes.status === 401) {
          this.onAuthInvalid?.(accountId);
          return true;
        }
        return false;
      } catch {
        // Network error or timeout while verifying 401 -> do not falsely force-logout user.
        return false;
      } finally {
        clearTimeout(timer);
        if (this.verifyingAuthAccountId === accountId) {
          this.verifyingAuthAccountId = null;
          this.verifyingAuthPromise = null;
        }
      }
    })();
    this.verifyingAuthPromise = run;
    return run;
  }

  private resolveEffectiveBaseUrl(account: DesktopAccount): { url: string; viaTailcat: boolean } {
    if (account.preferTailcat !== false && this.getTailcatBaseUrl) {
      const tcBase = this.getTailcatBaseUrl();
      if (tcBase) {
        return { url: tcBase.replace(/\/+$/, ''), viaTailcat: true };
      }
    }
    return { url: account.gatewayUrl.replace(/\/+$/, ''), viaTailcat: false };
  }

  async getActiveTransportTarget(): Promise<ActiveHostTransportTarget | null> {
    const creds = await this.store.getCredentials();
    if (!creds) return null;
    const effective = this.resolveEffectiveBaseUrl(creds.account);
    const directBase = creds.account.gatewayUrl.replace(/\/+$/, '');
    const fallbackBaseUrl = effective.viaTailcat && directBase !== effective.url ? directBase : undefined;
    return {
      accountId: creds.account.id,
      deviceId: creds.account.deviceId,
      baseUrl: effective.url,
      ...(fallbackBaseUrl ? { fallbackBaseUrl } : {}),
      token: creds.token,
    };
  }

  getFetchImpl(): typeof fetch {
    return this.fetchImpl;
  }

  isEventsStreamHealthy(maxIdleMs = 20_000): boolean {
    const events = this.streams.get('events');
    return Boolean(events && events.isOpen() && !events.isStale(maxIdleMs));
  }

  setForeground(focused: boolean): void {
    const next = Boolean(focused);
    const changed = this.foreground !== next;
    this.foreground = next;
    if (!next) {
      if (changed) {
        this.backgroundedAtMs = Date.now();
        this.streams.get('notifications')?.restart();
      }
      return;
    }
    this.backgroundedAtMs = 0;
    if (changed) {
      this.streams.get('notifications')?.restart();
    }
    const events = this.streams.get('events');
    if (events && events.isStale(20_000)) {
      events.restart();
    }
  }

  async pair(req: DesktopPairRequest): Promise<DesktopAccount> {
    const rawGateway = req.gatewayUrl.trim();
    const isTailcatEntry = isTailcatAddress(rawGateway);
    let resolvedTailcatLink = req.tailcatLink ? normalizeTailcatLink(req.tailcatLink) : undefined;
    let gatewayUrl: string;
    let pairTargetUrl: string;

    if (isTailcatEntry) {
      resolvedTailcatLink = normalizeTailcatLink(rawGateway);
      if (!this.startTailcatForward) {
        throw buildRpcError(503, { error: 'Tailcat tunnel unavailable' }, 'Tailcat tunnel unavailable');
      }
      const localUrl = await this.startTailcatForward(resolvedTailcatLink);
      if (!localUrl) {
        throw buildRpcError(503, { error: 'Failed to establish Tailcat tunnel' }, 'Failed to establish Tailcat tunnel');
      }
      pairTargetUrl = normalizeGatewayUrl(localUrl);
      gatewayUrl = req.publicServer ? normalizeGatewayUrl(req.publicServer) : pairTargetUrl;
    } else {
      gatewayUrl = normalizeGatewayUrl(rawGateway);
      pairTargetUrl = gatewayUrl;
    }

    const hasPass = typeof req.password === 'string' && req.password.length > 0;
    const pairingKey = typeof req.pairingKey === 'string' ? req.pairingKey.trim() : '';
    if (!hasPass && !pairingKey) {
      throw buildRpcError(400, { error: 'Provide password or pairing code' }, 'Provide password or pairing code');
    }

    const existingAccounts = await this.store.listAccounts();
    const canonicalTarget = canonicalizeGatewayUrl(gatewayUrl);
    const normalizedUsername = req.username?.trim().toLowerCase() || '';

    let resolvedClientDeviceId: string;
    if (req.keepPrevious) {
      resolvedClientDeviceId = generateAccountClientDeviceId();
    } else if (existingAccounts.length > 0) {
      const sameAccount = normalizedUsername
        ? existingAccounts.find(
            (a) =>
              canonicalizeGatewayUrl(a.gatewayUrl) === canonicalTarget &&
              (a.user?.username?.toLowerCase() ?? '') === normalizedUsername,
          )
        : undefined;
      resolvedClientDeviceId = sameAccount?.clientDeviceId || generateAccountClientDeviceId();
    } else {
      resolvedClientDeviceId = this.clientDeviceId;
    }

    const body: Record<string, unknown> = {
      deviceName: req.deviceName?.trim() || `RokBot Desktop (${this.platform})`,
      platform: 'desktop',
      clientKind: defaultClientKind(this.platform),
      clientDeviceId: resolvedClientDeviceId,
      bundleId: this.bundleId,
      ...(pairingKey && !hasPass ? { pairingKey } : { password: req.password }),
      ...(req.username?.trim() ? { username: req.username.trim() } : {}),
    };

    const reqInit: RequestInit = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-rokbot-client': `rokbot-desktop/${this.clientVersion}`,
      },
      body: JSON.stringify(body),
    };

    // Password logins try POST /connect/login first (supported by both Legacy Host and host-native);
    // pairingKey logins go straight to POST /connect/pair (with 404 fallback for older password mocks).
    const primaryEndpoint = pairingKey ? '/connect/pair' : '/connect/login';
    let res = await this.fetchImpl(`${pairTargetUrl}${primaryEndpoint}`, reqInit);
    if (res.status === 404 && !pairingKey) {
      res = await this.fetchImpl(`${pairTargetUrl}/connect/pair`, reqInit);
    }

    const parsed = await res.json().catch(() => null);
    if (!res.ok) {
      throw buildRpcError(res.status, parsed, `Sign in failed (${res.status})`);
    }

    const reply = parsed as {
      deviceId: string;
      token: string;
      gatewayUrl?: string;
      tailcatLink?: string | null;
      publicServer?: string | null;
      user?: { id: string; username: string; displayName: string; role: 'admin' | 'member' } | null;
    };
    const replyTailcatLink =
      typeof reply.tailcatLink === 'string' && reply.tailcatLink.trim()
        ? reply.tailcatLink.trim()
        : undefined;
    const finalTailcatLink = replyTailcatLink || resolvedTailcatLink;
    const finalPublicServer =
      (typeof reply.publicServer === 'string' && reply.publicServer.trim()
        ? normalizeGatewayUrl(reply.publicServer.trim())
        : undefined) ||
      (req.publicServer ? normalizeGatewayUrl(req.publicServer) : undefined);

    let canonicalGateway = gatewayUrl;
    if (reply.gatewayUrl) {
      canonicalGateway = resolveCanonicalDesktopGatewayUrl(gatewayUrl, reply.gatewayUrl, {
        isTailcatEntry,
        hasExplicitPublicServer: Boolean(req.publicServer),
      });
    } else if (finalPublicServer && isTailcatEntry) {
      canonicalGateway = finalPublicServer;
    }

    const hostLabel = finalTailcatLink && isTailcatEntry && !finalPublicServer
      ? 'Tailcat Host'
      : new URL(canonicalGateway).host;
    const label = reply.user?.displayName ? `${reply.user.displayName} @ ${hostLabel}` : hostLabel;

    const account = await this.store.upsertAccount({
      gatewayUrl: canonicalGateway,
      deviceId: reply.deviceId,
      clientDeviceId: resolvedClientDeviceId,
      token: reply.token,
      label,
      user: reply.user ?? null,
      adminTrusted: Boolean(hasPass && (!reply.user || reply.user.role === 'admin')),
      tailcatLink: finalTailcatLink,
      publicServer: finalPublicServer,
      preferTailcat: req.preferTailcat ?? true,
      makeActive: true,
    });

    this.clearVncTicketCache();
    this.voiceWsProxy.resetForAccountSwitch();
    this.restartStreams();
    return account;
  }

  /** Probes active Host `/connect/status` directly to discover or refresh its advertised `tailcat.link`. */
  async discoverTailcatLink(opts?: { force?: boolean }): Promise<string | null> {
    const creds = await this.store.getCredentials();
    if (!creds) return null;
    if (!opts?.force && creds.account.tailcatLink) return creds.account.tailcatLink;

    const statusBaseRaw = isLoopbackOrigin(creds.account.gatewayUrl)
      ? creds.account.publicServer?.trim() || ''
      : creds.account.gatewayUrl.trim();
    if (!statusBaseRaw) {
      return creds.account.tailcatLink ?? null;
    }

    const persistLink = async (nextLink: string | undefined): Promise<void> => {
      if (typeof this.store.updateAccountTailcatLink === 'function') {
        await this.store.updateAccountTailcatLink(creds.account.id, nextLink);
      } else {
        await this.store.upsertAccount({
          gatewayUrl: creds.account.gatewayUrl,
          deviceId: creds.account.deviceId,
          clientDeviceId: creds.account.clientDeviceId ?? this.clientDeviceId,
          token: creds.token,
          label: creds.account.label,
          user: creds.account.user ?? null,
          adminTrusted: creds.account.adminTrusted,
          tailcatLink: nextLink,
          publicServer: creds.account.publicServer,
          preferTailcat: creds.account.preferTailcat ?? true,
          makeActive: true,
        });
      }
    };

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6_000);
    timer.unref?.();
    try {
      const statusRes = await this.fetchImpl(`${statusBaseRaw.replace(/\/+$/, '')}/connect/status`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${creds.token}`,
          'x-rokbot-client': `rokbot-desktop/${this.clientVersion}`,
        },
        signal: ctrl.signal,
      });
      if (!statusRes.ok) return creds.account.tailcatLink ?? null;
      const stJson = (await statusRes.json().catch(() => null)) as {
        tailcat?: { enabled?: boolean; link?: string | null };
      } | null;
      const rawLink =
        stJson?.tailcat?.enabled && typeof stJson.tailcat.link === 'string'
          ? stJson.tailcat.link.trim()
          : '';
      if (rawLink) {
        let normalized: string;
        try {
          normalized = normalizeTailcatLink(rawLink);
        } catch {
          return creds.account.tailcatLink ?? null;
        }
        if (normalized !== creds.account.tailcatLink) {
          await persistLink(normalized);
        }
        return normalized;
      }
      if (stJson?.tailcat && stJson.tailcat.enabled === false) {
        if (creds.account.tailcatLink && !isLoopbackOrigin(creds.account.gatewayUrl)) {
          await persistLink(undefined);
        }
        return null;
      }
      return creds.account.tailcatLink ?? null;
    } catch {
      return creds.account.tailcatLink ?? null;
    } finally {
      clearTimeout(timer);
    }
  }

  abortRequest(requestId: string): boolean {
    if (!requestId) return false;
    const ctrl = this.inflightRequests.get(requestId);
    if (!ctrl) return false;
    ctrl.abort();
    this.inflightRequests.delete(requestId);
    return true;
  }

  async request(req: HostRequest): Promise<HostResponse> {
    const creds = await this.store.getCredentials();
    if (!creds) {
      throw buildRpcError(401, { error: 'Not paired with a RokBot Host' }, 'Not paired with a RokBot Host');
    }

    const rawRel = req.path.startsWith('/') ? req.path : `/${req.path}`;
    if (rawRel.startsWith('//') || rawRel.includes('\\') || /^\/[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(rawRel)) {
      throw buildRpcError(400, { error: 'Invalid host request path' }, 'Invalid host request path');
    }
    const baseOrigin = new URL(creds.account.gatewayUrl).origin;
    const resolved = new URL(rawRel, creds.account.gatewayUrl);
    if (resolved.origin !== baseOrigin) {
      throw buildRpcError(403, { error: 'Cross-origin host request blocked' }, 'Cross-origin host request blocked');
    }
    const effective = this.resolveEffectiveBaseUrl(creds.account);
    const targetUrl = effective.viaTailcat
      ? `${effective.url}${resolved.pathname}${resolved.search}`
      : resolved.toString();
    const directUrl = resolved.toString();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${creds.token}`,
      'x-rokbot-client': `rokbot-desktop/${this.clientVersion}`,
      'x-sand-slim-avatars': '1',
      ...(req.headers ?? {}),
    };

    let bodyInit: string | Uint8Array<ArrayBuffer> | undefined;
    const rawBodyEnc = headers['x-rokbot-body-encoding'] ?? headers['X-Rokbot-Body-Encoding'];
    if (rawBodyEnc) {
      delete headers['x-rokbot-body-encoding'];
      delete headers['X-Rokbot-Body-Encoding'];
    }
    if (req.body !== undefined && req.method !== 'GET') {
      if (typeof req.body === 'string' && rawBodyEnc?.toLowerCase() === 'base64') {
        bodyInit = new Uint8Array(Buffer.from(req.body, 'base64'));
      } else if (typeof req.body === 'string') {
        bodyInit = req.body;
      } else {
        bodyInit = JSON.stringify(req.body);
        if (!headers['Content-Type'] && !headers['content-type']) {
          headers['Content-Type'] = 'application/json';
        }
      }
    }

    const controller = new AbortController();
    const reqId = typeof req.requestId === 'string' && req.requestId.trim() ? req.requestId.trim() : undefined;
    if (reqId) {
      // Abort any prior in-flight request with the same id.
      this.inflightRequests.get(reqId)?.abort();
      this.inflightRequests.set(reqId, controller);
    }
    const timeoutMs = req.timeoutMs ?? 30_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const hasDirectFallback = effective.viaTailcat && directUrl !== targetUrl;
    const methodUpper = String(req.method).toUpperCase();
    const isIdempotent = methodUpper === 'GET' || methodUpper === 'HEAD' || methodUpper === 'OPTIONS';

    try {
      let res: Response;
      let tcTimedOut = false;
      const tcTimeoutMs = Math.min(Math.max(1_500, Math.floor(timeoutMs * 0.5)), 4_000);
      try {
        if (hasDirectFallback && isIdempotent && !req.longPoll) {
          const tcCtrl = new AbortController();
          const onOuterAbort = () => tcCtrl.abort();
          if (controller.signal.aborted) {
            tcCtrl.abort();
          } else {
            controller.signal.addEventListener('abort', onOuterAbort, { once: true });
          }
          const tcTimer = setTimeout(() => {
            tcTimedOut = true;
            tcCtrl.abort();
          }, tcTimeoutMs);
          tcTimer.unref?.();
          try {
            res = await this.fetchImpl(targetUrl, {
              method: req.method,
              headers,
              body: bodyInit,
              signal: tcCtrl.signal,
            });
          } finally {
            clearTimeout(tcTimer);
            controller.signal.removeEventListener('abort', onOuterAbort);
          }
        } else {
          res = await this.fetchImpl(targetUrl, {
            method: req.method,
            headers,
            body: bodyInit,
            signal: controller.signal,
          });
        }
      } catch (primaryErr) {
        if (hasDirectFallback && !controller.signal.aborted) {
          res = await this.fetchImpl(directUrl, {
            method: req.method,
            headers,
            body: bodyInit,
            signal: controller.signal,
          });
          const reason = tcTimedOut
            ? `Tailcat request timed out after ${tcTimeoutMs}ms`
            : primaryErr instanceof Error
              ? primaryErr.message
              : String(primaryErr);
          this.onTailcatTransportFailure?.(reason);
        } else {
          throw primaryErr;
        }
      }

      if (res.status === 401 && !req.path.startsWith('/connect/status')) {
        void this.confirmAuthInvalid(creds.account.id, effective.url, creds.token);
      }

      const respHeaders: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        respHeaders[k.toLowerCase()] = v;
      });

      const contentType = respHeaders['content-type'] ?? '';
      const mode = req.responseType ?? 'auto';
      let body: unknown;
      let bodyEncoding: HostResponse['bodyEncoding'];

      if (mode === 'base64') {
        const buf = Buffer.from(await res.arrayBuffer());
        body = buf.toString('base64');
        bodyEncoding = 'base64';
      } else if (mode === 'text') {
        body = await res.text();
        bodyEncoding = 'text';
      } else if (mode === 'json' || (mode === 'auto' && contentType.includes('application/json'))) {
        const text = await res.text();
        try {
          body = text ? JSON.parse(text) : null;
          bodyEncoding = 'json';
        } catch {
          body = text;
          bodyEncoding = 'text';
        }
      } else if (mode === 'auto' && /^(image|audio|video|application\/octet-stream|application\/zip)/i.test(contentType)) {
        const buf = Buffer.from(await res.arrayBuffer());
        body = buf.toString('base64');
        bodyEncoding = 'base64';
      } else {
        body = await res.text();
        bodyEncoding = 'text';
      }

      return {
        status: res.status,
        headers: respHeaders,
        body,
        bodyEncoding,
      };
    } finally {
      clearTimeout(timer);
      if (reqId && this.inflightRequests.get(reqId) === controller) {
        this.inflightRequests.delete(reqId);
      }
    }
  }

  /**
   * 4-category Network Diagnostics: API, SSE, Voice WS, and Latency.
   */
  async runNetworkDiagnostics(): Promise<NetworkDiagnosticsReport> {
    const creds = await this.store.getCredentials();
    const now = Date.now();
    if (!creds) {
      return {
        ok: false,
        timestampMs: now,
        gatewayUrl: null,
        categories: {
          api: { ok: false, latencyMs: 0, detail: 'No active Host account paired' },
          sse: { ok: false, latencyMs: 0, detail: 'No active Host account paired' },
          voiceWs: { ok: false, latencyMs: 0, detail: 'No active Host account paired' },
          latency: {
            ok: false,
            latencyMs: 0,
            detail: 'No active Host account paired',
            samplesMs: [],
            minMs: 0,
            avgMs: 0,
            maxMs: 0,
            jitterMs: 0,
            route: 'direct',
          },
        },
      };
    }

    const gatewayUrl = creds.account.gatewayUrl;
    const authHeaders = {
      Authorization: `Bearer ${creds.token}`,
      'x-rokbot-client': `rokbot-desktop/${this.clientVersion}`,
    };

    // 1. API probe
    const apiStart = Date.now();
    let apiRes: NetworkDiagnosticsReport['categories']['api'];
    try {
      const r = await this.request({ method: 'GET', path: '/local/speedtest/ping', timeoutMs: 5000 });
      const latencyMs = Math.max(1, Date.now() - apiStart);
      if (r.status >= 200 && r.status < 300) {
        apiRes = { ok: true, status: r.status, latencyMs, detail: `HTTP ${r.status} (/local/speedtest/ping)` };
      } else {
        const h = await this.request({ method: 'GET', path: '/health', timeoutMs: 5000 });
        const hLatency = Math.max(1, Date.now() - apiStart);
        apiRes = {
          ok: h.status >= 200 && h.status < 300,
          status: h.status,
          latencyMs: hLatency,
          detail: `HTTP ${h.status} (/health)`,
        };
      }
    } catch (err) {
      apiRes = {
        ok: false,
        latencyMs: Math.max(1, Date.now() - apiStart),
        detail: err instanceof Error ? err.message : String(err),
      };
    }

    // 2. SSE probe
    const sseStart = Date.now();
    let sseRes: NetworkDiagnosticsReport['categories']['sse'];
    const currentStreamState = this.streamStates.get('events')?.state;
    const effective = this.resolveEffectiveBaseUrl(creds.account);
    const directBase = gatewayUrl.replace(/\/+$/, '');
    const hasSseFallback = effective.viaTailcat && directBase !== effective.url;
    const probeSseUrl = async (url: string, timeoutMs: number): Promise<Response> => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), Math.max(500, timeoutMs));
      timer.unref?.();
      try {
        const res = await this.fetchImpl(url, {
          method: 'GET',
          headers: { ...authHeaders, Accept: 'text/event-stream' },
          signal: ctrl.signal,
        });
        clearTimeout(timer);
        ctrl.abort();
        return res;
      } catch (err) {
        clearTimeout(timer);
        throw err;
      }
    };
    try {
      let r: Response;
      let fellBackToDirect = false;
      let primaryErrReason: string | undefined;
      try {
        r = await probeSseUrl(`${effective.url}/events`, hasSseFallback ? 2_500 : 5_000);
      } catch (primaryErr) {
        if (hasSseFallback) {
          fellBackToDirect = true;
          primaryErrReason = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
          const remainingMs = Math.max(1_000, 5_000 - (Date.now() - sseStart));
          r = await probeSseUrl(`${directBase}/events`, remainingMs);
        } else {
          throw primaryErr;
        }
      }
      if (fellBackToDirect) {
        this.onTailcatTransportFailure?.(primaryErrReason || 'Tailcat SSE probe failed');
      }
      const latencyMs = Math.max(1, Date.now() - sseStart);
      const ct = r.headers.get('content-type') ?? '';
      const ok = r.ok && (ct.includes('text/event-stream') || r.status === 200);
      sseRes = {
        ok,
        status: r.status,
        latencyMs,
        detail: ok
          ? `SSE stream reachable (HTTP ${r.status}${currentStreamState ? `, live=${currentStreamState}` : ''})`
          : `SSE HTTP ${r.status}`,
      };
    } catch (err) {
      sseRes = {
        ok: currentStreamState === 'open',
        latencyMs: Math.max(1, Date.now() - sseStart),
        detail:
          currentStreamState === 'open'
            ? 'Active SSE stream open'
            : err instanceof Error
              ? err.message
              : String(err),
      };
    }

    // 3. Voice WS readiness probe (GET /local/voice/status avoids 404 when 'main' bot doesn't exist on legacy Host)
    const voiceStart = Date.now();
    let voiceRes: NetworkDiagnosticsReport['categories']['voiceWs'];
    try {
      const r = await this.request({
        method: 'GET',
        path: '/local/voice/status',
        timeoutMs: 5000,
        responseType: 'json',
      });
      const latencyMs = Math.max(1, Date.now() - voiceStart);
      if (r.status >= 200 && r.status < 300) {
        const bodyObj = r.body && typeof r.body === 'object' ? (r.body as Record<string, unknown>) : null;
        const available = bodyObj?.available ?? bodyObj?.configured ?? bodyObj?.ok ?? true;
        voiceRes = {
          ok: Boolean(available),
          status: r.status,
          latencyMs,
          detail: available ? `Voice ready (HTTP ${r.status})` : 'Voice not configured on Host',
        };
      } else {
        voiceRes = {
          ok: false,
          status: r.status,
          latencyMs,
          detail: `Voice endpoint HTTP ${r.status}`,
        };
      }
    } catch (err) {
      voiceRes = {
        ok: false,
        latencyMs: Math.max(1, Date.now() - voiceStart),
        detail: err instanceof Error ? err.message : String(err),
      };
    }

    // 4. Latency multi-sample probe (3 pings)
    const samplesMs: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const s = Date.now();
      try {
        const r = await this.request({ method: 'GET', path: '/local/speedtest/ping', timeoutMs: 4000 });
        if (r.status >= 200 && r.status < 500) {
          samplesMs.push(Math.max(1, Date.now() - s));
        }
      } catch {
        // omit failed sample
      }
    }
    const minMs = samplesMs.length > 0 ? Math.min(...samplesMs) : 0;
    const maxMs = samplesMs.length > 0 ? Math.max(...samplesMs) : 0;
    const avgMs =
      samplesMs.length > 0
        ? Math.round(samplesMs.reduce((acc, v) => acc + v, 0) / samplesMs.length)
        : 0;
    const jitterMs = samplesMs.length > 1 ? maxMs - minMs : 0;
    const tcStatus = this.getTailcatStatus?.();
    const activeTcBase = creds.account.preferTailcat !== false ? this.getTailcatBaseUrl?.() : null;
    const route: 'direct' | 'tailcat' =
      Boolean(activeTcBase) && tcStatus?.enabled !== false && tcStatus?.state === 'running'
        ? 'tailcat'
        : 'direct';
    // 4b. Bandwidth probes (1 MiB download, 512 KiB upload — best effort for Legacy Host)
    let downloadMbps: number | null = null;
    try {
      const dlBytesTarget = 1024 * 1024;
      const dlStart = Date.now();
      const dlRes = await this.request({
        method: 'GET',
        path: `/local/speedtest/download?bytes=${dlBytesTarget}`,
        timeoutMs: 8000,
        responseType: 'base64',
      });
      const dlElapsedMs = Math.max(1, Date.now() - dlStart);
      if (dlRes.status >= 200 && dlRes.status < 300) {
        const hdrBytes = Number(dlRes.headers?.['x-rokbot-speedtest-bytes'] || dlBytesTarget);
        const bytes = Number.isFinite(hdrBytes) && hdrBytes > 0 ? hdrBytes : dlBytesTarget;
        downloadMbps = Number(((bytes * 8) / (dlElapsedMs * 1000)).toFixed(2));
      }
    } catch {
      downloadMbps = null;
    }

    let uploadMbps: number | null = null;
    try {
      const ulSize = 512 * 1024;
      const ulPayload = Buffer.alloc(ulSize, 0x5a).toString('base64');
      const ulStart = Date.now();
      const ulRes = await this.request({
        method: 'POST',
        path: '/local/speedtest/upload',
        body: ulPayload,
        headers: { 'content-type': 'application/octet-stream' },
        timeoutMs: 8000,
        responseType: 'json',
      });
      const ulElapsedMs = Math.max(1, Date.now() - ulStart);
      if (ulRes.status >= 200 && ulRes.status < 300) {
        const data = ulRes.body && typeof ulRes.body === 'object' ? (ulRes.body as { bytes?: number; ms?: number }) : null;
        const bytes = data?.bytes && data.bytes > 0 ? data.bytes : Buffer.byteLength(ulPayload);
        const ms = data?.ms && data.ms > 0 ? data.ms : ulElapsedMs;
        uploadMbps = Number(((bytes * 8) / (ms * 1000)).toFixed(2));
      }
    } catch {
      uploadMbps = null;
    }

    const bwSuffix =
      downloadMbps !== null || uploadMbps !== null
        ? ` · ↓${downloadMbps ?? '—'} / ↑${uploadMbps ?? '—'} Mbps`
        : '';
    const tcPathSuffix = tcStatus?.path && tcStatus.path !== 'unknown' ? `/${tcStatus.path}` : '';
    const latencyRes: NetworkDiagnosticsReport['categories']['latency'] = {
      ok: samplesMs.length > 0,
      latencyMs: avgMs,
      detail:
        samplesMs.length > 0
          ? `${route}${tcStatus?.enabled ? ` (tailcat:${tcStatus.state}${tcPathSuffix})` : ''} avg ${avgMs}ms (min ${minMs}ms, max ${maxMs}ms, jitter ${jitterMs}ms)${bwSuffix}`
          : 'All latency ping probes failed',
      samplesMs,
      minMs,
      avgMs,
      maxMs,
      jitterMs,
      route,
      ...(downloadMbps !== null ? { downloadMbps } : {}),
      ...(uploadMbps !== null ? { uploadMbps } : {}),
    };

    return {
      ok: apiRes.ok && sseRes.ok && latencyRes.ok,
      timestampMs: Date.now(),
      gatewayUrl,
      categories: {
        api: apiRes,
        sse: sseRes,
        voiceWs: voiceRes,
        latency: latencyRes,
      },
    };
  }

  async rpc<T = unknown>(method: string, args: unknown = {}): Promise<T> {
    if (!/^[A-Za-z0-9_.-]+$/.test(method)) {
      throw buildRpcError(400, { error: `Invalid RPC method: ${method}` }, `Invalid RPC method: ${method}`);
    }
    const resp = await this.request({
      method: 'POST',
      path: `/api/${method}`,
      body: args ?? {},
      responseType: 'json',
    });
    if (resp.status < 200 || resp.status >= 300) {
      throw buildRpcError(resp.status, resp.body, `RPC ${method} failed (${resp.status})`);
    }
    return resp.body as T;
  }

  ensureStream(stream: 'events' | 'notifications', channels?: string[]): void {
    if (stream === 'events' && Array.isArray(channels) && channels.length > 0) {
      for (const ch of channels) {
        if (ch) this.subscribedChannels.add(ch);
      }
      for (const reqCh of this.requiredEventChannels) {
        this.subscribedChannels.add(reqCh);
      }
    }
    let existing = this.streams.get(stream);
    if (!existing) {
      existing = new ManagedSseStream({
        stream,
        getHeaders: (): Record<string, string> =>
          stream === 'notifications'
            ? { 'x-rokbot-foreground': this.foreground ? '1' : '0' }
            : {},
        getTarget: async () => {
          const creds = await this.store.getCredentials();
          if (!creds) return null;
          const effective = this.resolveEffectiveBaseUrl(creds.account);
          const directBase = creds.account.gatewayUrl.replace(/\/+$/, '');
          const fallbackBase = effective.viaTailcat && directBase !== effective.url ? directBase : undefined;
          if (stream === 'notifications') {
            return {
              url: `${effective.url}/notifications/events`,
              baseUrl: effective.url,
              ...(fallbackBase ? { fallbackUrl: `${fallbackBase}/notifications/events`, fallbackBaseUrl: fallbackBase } : {}),
              token: creds.token,
              accountId: creds.account.id,
            };
          }
          const q =
            this.subscribedChannels.size > 0
              ? `?channels=${encodeURIComponent(Array.from(this.subscribedChannels).join(','))}`
              : '';
          return {
            url: `${effective.url}/events${q}`,
            baseUrl: effective.url,
            ...(fallbackBase ? { fallbackUrl: `${fallbackBase}/events${q}`, fallbackBaseUrl: fallbackBase } : {}),
            token: creds.token,
            accountId: creds.account.id,
          };
        },
        fetchImpl: this.fetchImpl,
        sleepFn: this.sleepFn,
        onEvent: (ev) => this.onEvent?.(stream, ev),
        onState: (st) => {
          this.streamStates.set(stream, st);
          this.onConnectionChange?.(st);
        },
        onUnauthorized: (accountId, baseUrl, token) => this.confirmAuthInvalid(accountId, baseUrl, token),
      });
      this.streams.set(stream, existing);
      existing.start();
    } else if (!existing.isRunning()) {
      existing.start();
    } else if (stream === 'events' && Array.isArray(channels) && channels.length > 0) {
      existing.restart();
    } else if (!existing.isOpen()) {
      existing.restart();
    } else {
      const cached = this.streamStates.get(stream);
      if (cached) this.onConnectionChange?.(cached);
    }
  }

  stopStream(stream: 'events' | 'notifications'): void {
    const s = this.streams.get(stream);
    if (s) {
      s.stop();
      this.streams.delete(stream);
    }
  }

  restartStreams(): void {
    for (const s of this.streams.values()) {
      s.restart();
    }
  }

  stopAllStreams(): void {
    for (const s of this.streams.values()) {
      s.stop();
    }
    this.streams.clear();
  }

  /** Validates a `rokbot-host://` asset/media pathname against expected read-only prefixes. */
  isAllowedAssetPathname(pathname: string): boolean {
    if (
      pathname.startsWith('/avatars/') ||
      pathname.startsWith('/local/avatars/') ||
      pathname === '/local/user/avatar' ||
      pathname.startsWith('/local/user/avatar/') ||
      pathname === '/local/profile/avatar' ||
      pathname.startsWith('/local/profile/avatar/') ||
      pathname === '/api/avatar' ||
      pathname.startsWith('/api/avatar/') ||
      pathname.startsWith('/local/attachments/') ||
      pathname === '/local/files/content' ||
      pathname === '/local/voice/memo/stream' ||
      pathname === '/local/voice/replay/stream' ||
      pathname.startsWith('/local/audio/') ||
      pathname.startsWith('/canvas/') ||
      pathname.startsWith('/vnc/')
    ) {
      return true;
    }
    return this.isAllowedPluginUiPathname(pathname);
  }

  /** Resolves `rokbot-host://<accountId>/<path>` into an upstream Host URL + Bearer token. */
  async resolveAssetRequest(rawUrl: string): Promise<{ targetUrl: string; token: string } | null> {
    if (typeof rawUrl !== 'string' || rawUrl.includes('\0') || rawUrl.includes('\\')) {
      return null;
    }
    // Reject raw traversal segments before `new URL()` dot-normalizes them away.
    const schemeEnd = rawUrl.indexOf('://');
    if (schemeEnd > 0) {
      const afterScheme = rawUrl.slice(schemeEnd + 3);
      const pathStart = afterScheme.indexOf('/');
      if (pathStart >= 0) {
        const rawPathPart = afterScheme.slice(pathStart).split(/[?#]/, 1)[0] ?? '';
        if (rawPathPart.includes('..') || rawPathPart.includes('\\') || rawPathPart.includes('\0')) {
          return null;
        }
        try {
          const decodedRawPathPart = decodeURIComponent(rawPathPart);
          if (
            decodedRawPathPart.includes('..') ||
            decodedRawPathPart.includes('\\') ||
            decodedRawPathPart.includes('\0')
          ) {
            return null;
          }
        } catch {
          return null;
        }
      }
    }
    let parsed: URL;
    let decodedPathname: string;
    try {
      parsed = new URL(rawUrl);
      decodedPathname = decodeURIComponent(parsed.pathname);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'rokbot-host:') return null;
    const accountId = parsed.hostname === 'active' ? undefined : parsed.hostname;
    const creds = await this.store.getCredentials(accountId);
    if (!creds) return null;
    const upstreamPath = `${parsed.pathname}${parsed.search}`;
    if (
      upstreamPath.startsWith('//') ||
      upstreamPath.includes('\\') ||
      upstreamPath.includes('\0') ||
      parsed.pathname.includes('..') ||
      decodedPathname.includes('..') ||
      decodedPathname.includes('\\') ||
      decodedPathname.includes('\0') ||
      /^\/[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(upstreamPath)
    ) {
      return null;
    }
    const normalizedPathname = path.posix.normalize(decodedPathname);
    if (
      !this.isAllowedAssetPathname(parsed.pathname) ||
      !this.isAllowedAssetPathname(decodedPathname) ||
      !this.isAllowedAssetPathname(normalizedPathname)
    ) {
      return null;
    }
    const resolved = new URL(upstreamPath || '/', creds.account.gatewayUrl);
    if (
      resolved.origin !== new URL(creds.account.gatewayUrl).origin ||
      !this.isAllowedAssetPathname(resolved.pathname)
    ) {
      return null;
    }
    const effective = this.resolveEffectiveBaseUrl(creds.account);
    return {
      targetUrl: effective.viaTailcat
        ? `${effective.url}${resolved.pathname}${resolved.search}`
        : resolved.toString(),
      token: creds.token,
    };
  }

  /**
   * Validates a Host-relative `/vnc/...` path (rejecting traversal or non-VNC paths) and resolves
   * it directly against the active account's `gatewayUrl` with zero Bearer token so embedded noVNC
   * iframes can establish `ws://`/`wss://` WebSocket connections using their URL `ticket`.
   */
  async resolveVncUrl(rawPath: string): Promise<string> {
    if (typeof rawPath !== 'string') {
      throw buildRpcError(400, { error: 'Invalid VNC path' }, 'Invalid VNC path');
    }
    let candidate = rawPath.trim();
    // Legacy Host rewrites vncUrl into an absolute URL (http://<host-origin>/vnc/...).
    // Extract its pathname + search so we can safely rebase it onto the active gateway / Tailcat tunnel.
    let absOrigin: string | null = null;
    if (/^https?:\/\//i.test(candidate)) {
      let abs: URL;
      try {
        abs = new URL(candidate);
      } catch {
        throw buildRpcError(400, { error: 'Invalid VNC path' }, 'Invalid VNC path');
      }
      absOrigin = abs.origin;
      candidate = `${abs.pathname}${abs.search}`;
    }
    if (
      !candidate.startsWith('/vnc/') ||
      candidate.startsWith('//') ||
      candidate.includes('\\') ||
      candidate.includes('..')
    ) {
      throw buildRpcError(400, { error: 'Invalid VNC path' }, 'Invalid VNC path');
    }

    const rawPathname = candidate.split(/[?#]/, 1)[0] ?? '';
    let decodedRawPathname: string;
    try {
      decodedRawPathname = decodeURIComponent(rawPathname);
    } catch {
      throw buildRpcError(400, { error: 'Invalid VNC path' }, 'Invalid VNC path');
    }
    if (
      !decodedRawPathname.startsWith('/vnc/') ||
      decodedRawPathname.includes('..') ||
      decodedRawPathname.includes('\\')
    ) {
      throw buildRpcError(400, { error: 'Invalid VNC path' }, 'Invalid VNC path');
    }

    if (absOrigin) {
      const creds = await this.store.getCredentials();
      if (!creds) {
        throw buildRpcError(401, { error: 'Not paired' }, 'Not paired');
      }
      const allowedOrigins = new Set<string>();
      try {
        allowedOrigins.add(new URL(creds.account.gatewayUrl).origin);
      } catch {
        // ignore
      }
      if (creds.account.publicServer) {
        try {
          allowedOrigins.add(new URL(creds.account.publicServer).origin);
        } catch {
          // ignore
        }
      }
      const tcBase = this.getTailcatBaseUrl?.();
      if (tcBase) {
        try {
          allowedOrigins.add(new URL(tcBase).origin);
        } catch {
          // ignore
        }
      }
      if (!allowedOrigins.has(absOrigin)) {
        throw buildRpcError(400, { error: 'Invalid VNC path' }, 'Invalid VNC path');
      }
    }

    let parsedCandidate: URL;
    let decodedPathname: string;
    try {
      parsedCandidate = new URL(candidate, 'http://localhost');
      decodedPathname = decodeURIComponent(parsedCandidate.pathname);
    } catch {
      throw buildRpcError(400, { error: 'Invalid VNC path' }, 'Invalid VNC path');
    }

    if (
      parsedCandidate.origin !== 'http://localhost' ||
      !parsedCandidate.pathname.startsWith('/vnc/') ||
      !decodedPathname.startsWith('/vnc/') ||
      decodedPathname.includes('..') ||
      decodedPathname.includes('\\')
    ) {
      throw buildRpcError(400, { error: 'Invalid VNC path' }, 'Invalid VNC path');
    }

    const creds = await this.store.getCredentials();
    if (!creds) {
      throw buildRpcError(401, { error: 'Not paired with a RokBot Host' }, 'Not paired with a RokBot Host');
    }

    const gatewayOrigin = new URL(creds.account.gatewayUrl).origin;
    const resolved = new URL(candidate, creds.account.gatewayUrl);
    if (resolved.origin !== gatewayOrigin) {
      throw buildRpcError(400, { error: 'Invalid VNC path' }, 'Invalid VNC path');
    }
    const effective = this.resolveEffectiveBaseUrl(creds.account);
    const finalUrl = effective.viaTailcat
      ? new URL(`${effective.url}${resolved.pathname}${resolved.search}`)
      : resolved;

    // Ensure `encrypt` matches the actual protocol (critical when rebasing https:// onto http://127.0.0.1 Tailcat).
    if (finalUrl.searchParams.has('encrypt')) {
      finalUrl.searchParams.set('encrypt', finalUrl.protocol === 'https:' ? '1' : '0');
    } else if (effective.viaTailcat) {
      finalUrl.searchParams.set('encrypt', finalUrl.protocol === 'https:' ? '1' : '0');
    }

    // Cache ticket per (origin, slot) so Chromium sub-resource requests (CSS/JS/SVG/WS)
    // authenticate on Legacy Host even when SameSite=Strict cookies are blocked in Electron iframes.
    const slotMatch = /^\/vnc\/([^/]+)\//.exec(finalUrl.pathname);
    let ticket = finalUrl.searchParams.get('ticket');
    if (!ticket) {
      const rawWsPath = finalUrl.searchParams.get('path');
      if (rawWsPath) {
        try {
          ticket = new URL(rawWsPath, 'http://vnc.invalid').searchParams.get('ticket');
        } catch {
          // ignore malformed path query
        }
      }
    }
    if (slotMatch?.[1] && ticket) {
      this.setCachedVncTicket(this.vncTicketCacheKey(creds.account.id, finalUrl.origin, slotMatch[1]), ticket);
    }

    return finalUrl.toString();
  }

  /**
   * Returns auth headers for active Host / Tailcat `/vnc/*` requests.
   * IMPORTANT: Legacy Host (`host/server/index.mjs`) ignores the URL/cookie ticket whenever
   * an `Authorization` header is present and mints a blank ticket instead. When a ticket is
   * cached, return ONLY `Cookie` + `hasTicket: true` (never `Authorization`).
   * Returns `null` for non-matching origins or non-VNC paths.
   */
  getVncRequestAuthHeaders(rawUrl: string): { cookie?: string; authorization?: string; hasTicket?: boolean } | null {
    if (typeof rawUrl !== 'string' || rawUrl.includes('\0') || rawUrl.includes('\\')) {
      return null;
    }
    let target: URL;
    let decodedPathname: string;
    try {
      target = new URL(rawUrl);
      decodedPathname = decodeURIComponent(target.pathname);
    } catch {
      return null;
    }
    if (
      target.pathname.includes('..') ||
      decodedPathname.includes('..') ||
      decodedPathname.includes('\\') ||
      decodedPathname.includes('\0')
    ) {
      return null;
    }
    const normalizedPathname = path.posix.normalize(decodedPathname);
    const slotMatch = /^\/vnc\/([^/]+)(?:\/|$)/.exec(target.pathname);
    const decodedSlotMatch = /^\/vnc\/([^/]+)(?:\/|$)/.exec(decodedPathname);
    const normSlotMatch = /^\/vnc\/([^/]+)(?:\/|$)/.exec(normalizedPathname);
    if (!slotMatch?.[1] || !decodedSlotMatch?.[1] || !normSlotMatch?.[1]) return null;
    const slot = slotMatch[1];

    const creds = this.store.getActiveCredentialsSync?.() ?? null;
    const active = this.store.getActiveAccountSync?.() ?? null;
    const allowedOrigins = new Set<string>();
    const gatewayRaw = creds?.account?.gatewayUrl ?? active?.gatewayUrl;
    if (gatewayRaw) {
      try {
        allowedOrigins.add(new URL(gatewayRaw).origin);
      } catch {
        // ignore
      }
    }
    const publicRaw = creds?.account?.publicServer ?? active?.publicServer;
    if (publicRaw) {
      try {
        allowedOrigins.add(new URL(publicRaw).origin);
      } catch {
        // ignore
      }
    }
    const tcBase = this.getTailcatBaseUrl?.();
    if (tcBase) {
      try {
        allowedOrigins.add(new URL(tcBase).origin);
      } catch {
        // ignore
      }
    }
    const httpProto =
      target.protocol === 'wss:' ? 'https:' : target.protocol === 'ws:' ? 'http:' : target.protocol;
    const normalizedOrigin = `${httpProto}//${target.host}`;
    if (!allowedOrigins.has(normalizedOrigin)) return null;

    const accountId = creds?.account?.id ?? active?.id ?? '';
    const urlTicket = target.searchParams.get('ticket');
    const cacheKey = this.vncTicketCacheKey(accountId, normalizedOrigin, slot);
    if (urlTicket) {
      this.setCachedVncTicket(cacheKey, urlTicket);
    }
    const cachedTicket = urlTicket || this.getCachedVncTicket(cacheKey);
    if (cachedTicket) {
      return {
        cookie: `rokbot_vnc_${slot}=${cachedTicket}`,
        hasTicket: true,
      };
    }
    if (creds?.token) {
      return {
        authorization: `Bearer ${creds.token}`,
        hasTicket: false,
      };
    }
    return null;
  }

  private isAllowedPluginUiPathname(pathname: string): boolean {
    if (/^\/plugins\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:\/|$)/.test(pathname)) {
      return true;
    }
    if (pathname.startsWith('/plugin-ui/')) {
      return true;
    }
    return /^\/local\/plugins\/[^/]+\/ui(?:\/|$)/.test(pathname);
  }

  /**
   * Validates a Host-relative or active-Host plugin UI path (`/plugins/agy-remote/*`, `/plugin-ui/*`,
   * `/local/plugins/<id>/ui`) and resolves it onto the active account's effective HTTP(S) origin
   * (rebasing onto Tailcat loopback when active) so interactive plugin iframes can issue POST/PATCH
   * requests, receive cookies, and open WebSockets directly.
   */
  async resolvePluginUiUrl(rawPath: string): Promise<string> {
    if (typeof rawPath !== 'string') {
      throw buildRpcError(400, { error: 'Invalid plugin UI path' }, 'Invalid plugin UI path');
    }
    let candidate = rawPath.trim();
    let absOrigin: string | null = null;
    if (/^https?:\/\//i.test(candidate)) {
      let abs: URL;
      try {
        abs = new URL(candidate);
      } catch {
        throw buildRpcError(400, { error: 'Invalid plugin UI path' }, 'Invalid plugin UI path');
      }
      absOrigin = abs.origin;
      candidate = `${abs.pathname}${abs.search}`;
    }
    if (
      !candidate ||
      candidate.startsWith('//') ||
      candidate.includes('\\') ||
      candidate.includes('..')
    ) {
      throw buildRpcError(400, { error: 'Invalid plugin UI path' }, 'Invalid plugin UI path');
    }

    let parsedCandidate: URL;
    let decodedPathname: string;
    try {
      parsedCandidate = new URL(candidate, 'http://localhost');
      decodedPathname = decodeURIComponent(parsedCandidate.pathname);
    } catch {
      throw buildRpcError(400, { error: 'Invalid plugin UI path' }, 'Invalid plugin UI path');
    }

    if (
      parsedCandidate.origin !== 'http://localhost' ||
      !this.isAllowedPluginUiPathname(parsedCandidate.pathname) ||
      !this.isAllowedPluginUiPathname(decodedPathname) ||
      decodedPathname.includes('..') ||
      decodedPathname.includes('\\')
    ) {
      throw buildRpcError(400, { error: 'Invalid plugin UI path' }, 'Invalid plugin UI path');
    }

    const creds = await this.store.getCredentials();
    if (!creds) {
      throw buildRpcError(401, { error: 'Not paired with a RokBot Host' }, 'Not paired with a RokBot Host');
    }

    if (absOrigin) {
      const allowedOrigins = new Set<string>();
      try {
        allowedOrigins.add(new URL(creds.account.gatewayUrl).origin);
      } catch {
        // ignore
      }
      if (creds.account.publicServer) {
        try {
          allowedOrigins.add(new URL(creds.account.publicServer).origin);
        } catch {
          // ignore
        }
      }
      const tcBase = this.getTailcatBaseUrl?.();
      if (tcBase) {
        try {
          allowedOrigins.add(new URL(tcBase).origin);
        } catch {
          // ignore
        }
      }
      const stableBase = this.getStablePluginUiBaseUrl?.();
      if (stableBase) {
        try {
          allowedOrigins.add(new URL(stableBase).origin);
        } catch {
          // ignore
        }
      }
      if (!allowedOrigins.has(absOrigin)) {
        throw buildRpcError(400, { error: 'Invalid plugin UI path' }, 'Invalid plugin UI path');
      }
    }

    const gatewayOrigin = new URL(creds.account.gatewayUrl).origin;
    const resolved = new URL(candidate, creds.account.gatewayUrl);
    if (resolved.origin !== gatewayOrigin) {
      throw buildRpcError(400, { error: 'Invalid plugin UI path' }, 'Invalid plugin UI path');
    }

    if (
      parsedCandidate.pathname === '/plugins/agy-remote' ||
      parsedCandidate.pathname.startsWith('/plugins/agy-remote/')
    ) {
      const localAgy = this.getLocalAgyProxy?.();
      const reqMachine = parsedCandidate.searchParams.get('machine')?.trim() || '';
      if (
        localAgy &&
        localAgy.proxyUrl &&
        localAgy.hubOnline &&
        (!reqMachine || reqMachine === localAgy.machineId)
      ) {
        let localPath = parsedCandidate.pathname;
        if (localPath === '/plugins/agy-remote') {
          localPath = '/';
        } else if (localPath.startsWith('/plugins/agy-remote/')) {
          localPath = localPath.slice('/plugins/agy-remote'.length);
        }
        if (!localPath.startsWith('/')) localPath = `/${localPath}`;
        const localParams = new URLSearchParams(parsedCandidate.searchParams);
        localParams.delete('ticket');
        localParams.delete('machine');
        const theme = localParams.get('theme');
        if ((theme === 'dark' || theme === 'light') && !localParams.has('hostTheme')) {
          localParams.set('hostTheme', theme);
        }
        const qs = localParams.toString();
        return `${localAgy.proxyUrl.replace(/\/+$/, '')}${localPath}${qs ? `?${qs}` : ''}`;
      }
    }

    const effective = this.resolveEffectiveBaseUrl(creds.account);
    const stableBase = this.getStablePluginUiBaseUrl?.()?.replace(/\/+$/, '');
    const finalUrl = effective.viaTailcat
      ? new URL(`${stableBase || effective.url}${resolved.pathname}${resolved.search}`)
      : resolved;

    return finalUrl.toString();
  }

  /**
   * Returns auth context for active Host / Tailcat plugin UI requests (HTTP & WebSocket).
   * Returns `null` for non-plugin paths or foreign origins.
   */
  getPluginUiRequestAuthHeaders(rawUrl: string): { authorization?: string; allowedOrigin: true } | null {
    if (typeof rawUrl !== 'string' || rawUrl.includes('\0') || rawUrl.includes('\\')) {
      return null;
    }
    let target: URL;
    let decodedPathname: string;
    try {
      target = new URL(rawUrl);
      decodedPathname = decodeURIComponent(target.pathname);
    } catch {
      return null;
    }
    if (
      target.pathname.includes('..') ||
      target.pathname.includes('\\') ||
      target.pathname.includes('\0') ||
      decodedPathname.includes('..') ||
      decodedPathname.includes('\\') ||
      decodedPathname.includes('\0')
    ) {
      return null;
    }
    const normalizedPathname = path.posix.normalize(decodedPathname);
    if (
      !this.isAllowedPluginUiPathname(target.pathname) ||
      !this.isAllowedPluginUiPathname(decodedPathname) ||
      !this.isAllowedPluginUiPathname(normalizedPathname)
    ) {
      return null;
    }

    const creds = this.store.getActiveCredentialsSync?.() ?? null;
    const active = this.store.getActiveAccountSync?.() ?? null;
    const allowedOrigins = new Set<string>();
    const gatewayRaw = creds?.account?.gatewayUrl ?? active?.gatewayUrl;
    if (gatewayRaw) {
      try {
        allowedOrigins.add(new URL(gatewayRaw).origin);
      } catch {
        // ignore
      }
    }
    const publicRaw = creds?.account?.publicServer ?? active?.publicServer;
    if (publicRaw) {
      try {
        allowedOrigins.add(new URL(publicRaw).origin);
      } catch {
        // ignore
      }
    }
    const tcBase = this.getTailcatBaseUrl?.();
    if (tcBase) {
      try {
        allowedOrigins.add(new URL(tcBase).origin);
      } catch {
        // ignore
      }
    }
    const stableBase = this.getStablePluginUiBaseUrl?.();
    if (stableBase) {
      try {
        allowedOrigins.add(new URL(stableBase).origin);
      } catch {
        // ignore
      }
    }
    const httpProto =
      target.protocol === 'wss:' ? 'https:' : target.protocol === 'ws:' ? 'http:' : target.protocol;
    const normalizedOrigin = `${httpProto}//${target.host}`;
    if (!allowedOrigins.has(normalizedOrigin)) return null;

    return {
      ...(creds?.token ? { authorization: `Bearer ${creds.token}` } : {}),
      allowedOrigin: true,
    };
  }

  private isAllowedVoiceWsPathname(pathname: string): boolean {
    const normalized = pathname.replace(/\/+$/, '') || '/';
    return (
      normalized === '/local/voice/realtime' ||
      normalized === '/local/voice/ws' ||
      normalized === '/ws/voice' ||
      normalized === '/voice/ws' ||
      normalized === '/voice'
    );
  }

  /**
   * Registers a Host-issued Voice WebSocket URL behind the local loopback relay so:
   * - `Origin` is rewritten to the upstream origin (avoiding `rokbot-app://app` 403 rejections).
   * - Tailcat is attempted first when active, with automatic fallback to the direct gateway URL.
   */
  async resolveVoiceWsUrl(rawUrl: string): Promise<string> {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      throw buildRpcError(400, { error: 'Invalid voice WebSocket URL' }, 'Invalid voice WebSocket URL');
    }
    const creds = await this.store.getCredentials();
    if (!creds) {
      throw buildRpcError(401, { error: 'Not paired with a RokBot Host' }, 'Not paired with a RokBot Host');
    }
    let parsed: URL;
    let decodedPathname: string;
    const trimmed = rawUrl.trim();
    if (trimmed.startsWith('//') || trimmed.includes('\\') || trimmed.includes('..')) {
      throw buildRpcError(400, { error: 'Invalid voice WebSocket URL' }, 'Invalid voice WebSocket URL');
    }
    try {
      parsed = trimmed.startsWith('/') ? new URL(trimmed, creds.account.gatewayUrl) : new URL(trimmed);
      decodedPathname = decodeURIComponent(parsed.pathname);
    } catch {
      throw buildRpcError(400, { error: 'Invalid voice WebSocket URL' }, 'Invalid voice WebSocket URL');
    }
    if (!['ws:', 'wss:', 'http:', 'https:'].includes(parsed.protocol)) {
      throw buildRpcError(400, { error: 'Invalid voice WebSocket protocol' }, 'Invalid voice WebSocket protocol');
    }
    if (
      decodedPathname.includes('..') ||
      decodedPathname.includes('\\') ||
      !this.isAllowedVoiceWsPathname(parsed.pathname) ||
      !this.isAllowedVoiceWsPathname(decodedPathname)
    ) {
      throw buildRpcError(400, { error: 'Invalid voice WebSocket path' }, 'Invalid voice WebSocket path');
    }
    const effective = this.resolveEffectiveBaseUrl(creds.account);
    const primaryBase = new URL(effective.url);
    const primaryWsProto = primaryBase.protocol === 'https:' ? 'wss:' : 'ws:';
    const primaryUrl = `${primaryWsProto}//${primaryBase.host}${parsed.pathname}${parsed.search}`;

    const directBaseRaw = creds.account.gatewayUrl.replace(/\/+$/, '');
    let fallbackUrl: string | undefined;
    if (effective.viaTailcat && directBaseRaw !== effective.url) {
      const directBase = new URL(directBaseRaw);
      const directWsProto = directBase.protocol === 'https:' ? 'wss:' : 'ws:';
      fallbackUrl = `${directWsProto}//${directBase.host}${parsed.pathname}${parsed.search}`;
    }

    return await this.voiceWsProxy.registerTarget({ primaryUrl, fallbackUrl });
  }

  resetVoiceProxyForAccountSwitch(): void {
    this.voiceWsProxy.resetForAccountSwitch();
  }

  disposeVoiceProxy(): void {
    this.voiceWsProxy.close();
  }
}

export function createClientDeviceId(seedPath?: string): string {
  if (seedPath) {
    return crypto.createHash('sha256').update(seedPath).digest('hex').slice(0, 32);
  }
  return crypto.randomUUID();
}
