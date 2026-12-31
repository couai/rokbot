/**
 * Server-Sent Events parsing plus the shared HTTP driver (with `postWithFallback`)
 * used by every streaming adapter.
 *
 * `parseSse` follows WHATWG event-stream rules (CRLF/LF/CR, chunk-split CRLF, comments,
 * multi-line `data:`, `event:` names, pending EOF event) AND splits glued JSON frames on
 * a single `data:` line (`data: {...}data: {...}data: [DONE]`) produced by some gateways.
 */

import {
  deleteJsonPath,
  parseRetryAfterMs,
  readBoundedErrorBody,
  redactApiKey,
  rejectedOptionalParam,
} from './model-errors.js';
import {
  ProviderError,
  type FetchLike,
  type ProviderAdaptationState,
  type ProviderErrorDetails,
  type StreamEvent,
  type Usage,
} from './types.js';

export const MAX_SSE_EVENT_CHARS = 16 * 1024 * 1024;
const MAX_PRE_STREAM_FALLBACKS = 6;

export interface SseEvent {
  event?: string;
  data: string;
  id?: string;
}

interface GluedScanState {
  from: number;
  scan: number;
  depth: number;
  quoted: boolean;
  escaped: boolean;
  end: number;
}

function isLeadingCommentPrefix(buf: string): boolean {
  for (let i = 0; i < buf.length; i++) {
    const c = buf.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11 || c === 0xa0) {
      continue;
    }
    return c === 58 /* ':' */;
  }
  return false;
}

export async function* parseSse(
  body: ReadableStream<Uint8Array>,
  opts: { maxEventChars?: number; signal?: AbortSignal; onActivity?: () => void } = {},
): AsyncGenerator<SseEvent> {
  const maxEventChars = opts.maxEventChars ?? MAX_SSE_EVENT_CHARS;
  const signal = opts.signal;
  const onActivity = opts.onActivity;
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  }
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  let scanFrom = 0;
  let firstData = '';
  let extraDataLines: string[] | undefined;
  let hasData = false;
  let bufferedChars = 0;
  let eventName: string | undefined;
  let lastId: string | undefined;

  let abortReadReject: ((reason?: unknown) => void) | null = null;
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
    abortReadReject?.(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const takeEvent = (): SseEvent | undefined => {
    if (!hasData) {
      eventName = undefined;
      return undefined;
    }
    const ev: SseEvent = {
      data: extraDataLines ? extraDataLines.join('\n') : firstData,
    };
    if (eventName !== undefined && eventName !== '') ev.event = eventName;
    if (lastId !== undefined) ev.id = lastId;
    firstData = '';
    extraDataLines = undefined;
    hasData = false;
    bufferedChars = 0;
    eventName = undefined;
    return ev;
  };

  /**
   * Detect and split glued JSON frames on a single `data:` line:
   * `data: {...}data: {...}data: [DONE]`.
   * Only splits when a complete balanced JSON object/array is immediately followed by `data:`.
   */
  const splitGluedDataLine = (line: string): string[] | null => {
    if (!line.startsWith('data:')) return null;
    let remaining = line;
    const frames: string[] = [];
    let glued = false;
    while (remaining.startsWith('data:')) {
      let from = 5;
      while (remaining[from] === ' ' || remaining[from] === '\t') from++;
      if (from >= remaining.length) break;
      const opener = remaining[from];
      if (opener !== '{' && opener !== '[') {
        if (glued) {
          frames.push(remaining.slice(from));
          remaining = '';
        }
        break;
      }
      const state: GluedScanState = { from, scan: from, depth: 0, quoted: false, escaped: false, end: 0 };
      for (; state.scan < remaining.length; state.scan++) {
        const ch = remaining[state.scan]!;
        if (state.quoted) {
          if (state.escaped) state.escaped = false;
          else if (ch === '\\') state.escaped = true;
          else if (ch === '"') state.quoted = false;
        } else if (ch === '"') {
          state.quoted = true;
        } else if (ch === '{' || ch === '[') {
          state.depth++;
        } else if ((ch === '}' || ch === ']') && --state.depth === 0) {
          state.end = state.scan + 1;
          break;
        }
      }
      if (!state.end) break;
      if (remaining.startsWith('data:', state.end)) {
        frames.push(remaining.slice(state.from, state.end));
        remaining = remaining.slice(state.end);
        glued = true;
        continue;
      }
      if (glued && state.end === remaining.length) {
        frames.push(remaining.slice(state.from));
        remaining = '';
      }
      break;
    }
    return glued && frames.length > 0 ? frames : null;
  };

  let gluedLinePending = false;
  const pushDataLine = (lineLength: number, value: string): void => {
    bufferedChars += lineLength + 1;
    if (bufferedChars > maxEventChars) {
      throw new ProviderError('Model SSE event exceeds size limit', 413, false);
    }
    if (!hasData) {
      firstData = value;
      hasData = true;
    } else if (extraDataLines) {
      extraDataLines.push(value);
    } else {
      extraDataLines = [firstData, value];
    }
    onActivity?.();
  };

  const processLine = (line: string): SseEvent | SseEvent[] | undefined => {
    if (line === '') {
      if (gluedLinePending) {
        gluedLinePending = false;
        return undefined;
      }
      return takeEvent();
    }
    if (line.charCodeAt(0) === 58 /* ':' */) return undefined;
    if (line.startsWith('data:')) {
      if (!hasData && line.indexOf('data:', 5) !== -1) {
        const gluedFrames = splitGluedDataLine(line);
        if (gluedFrames) {
          gluedLinePending = true;
          onActivity?.();
          const evName = eventName !== undefined && eventName !== '' ? eventName : undefined;
          eventName = undefined;
          return gluedFrames.map((data) => ({
            data,
            ...(evName ? { event: evName } : {}),
            ...(lastId !== undefined ? { id: lastId } : {}),
          }));
        }
      }
      gluedLinePending = false;
      const valueStart = line.charCodeAt(5) === 32 /* ' ' */ ? 6 : 5;
      pushDataLine(line.length, line.slice(valueStart));
      return undefined;
    }
    gluedLinePending = false;
    if (line.startsWith('event:')) {
      const valueStart = line.charCodeAt(6) === 32 /* ' ' */ ? 7 : 6;
      eventName = line.slice(valueStart);
      onActivity?.();
      return undefined;
    }
    if (line.startsWith('id:')) {
      const valueStart = line.charCodeAt(3) === 32 /* ' ' */ ? 4 : 3;
      const value = line.slice(valueStart);
      if (!value.includes('\0')) lastId = value;
      onActivity?.();
      return undefined;
    }
    return undefined;
  };

  let finishedCleanly = false;
  try {
    for (;;) {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      }
      const { value, done } = signal
        ? await new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
            if (signal.aborted) {
              reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
              return;
            }
            abortReadReject = reject;
            reader.read().then(
              (res) => {
                abortReadReject = null;
                resolve(res);
              },
              (err) => {
                abortReadReject = null;
                reject(err);
              },
            );
          })
        : await reader.read();
      const decoded = done ? decoder.decode() : value && value.byteLength > 0 ? decoder.decode(value, { stream: true }) : '';
      if (decoded.length > 0) {
        buf = buf.length === 0 ? decoded : buf + decoded;
      }
      let start = 0;
      let trailingCr = false;
      for (let i = scanFrom; i < buf.length; i++) {
        const c = buf.charCodeAt(i);
        if (c !== 10 && c !== 13) continue;
        // A trailing CR may be the first half of a CRLF split across chunks: wait for more.
        if (c === 13 && i === buf.length - 1 && !done) {
          trailingCr = true;
          break;
        }
        const line = buf.slice(start, i);
        if (c === 13 && buf.charCodeAt(i + 1) === 10) i++;
        start = i + 1;
        const out = processLine(line);
        if (out !== undefined) {
          if (Array.isArray(out)) {
            for (const ev of out) yield ev;
          } else {
            yield out;
          }
        }
      }
      if (start === buf.length) {
        buf = '';
        scanFrom = 0;
      } else {
        if (start > 0) buf = buf.slice(start);
        scanFrom = trailingCr ? Math.max(0, buf.length - 1) : buf.length;
      }
      // Only treat partial non-comment bytes (e.g. a large JSON data: frame split across chunks) as activity;
      // keepalive comments (": ping") must never reset the idle timer.
      if (buf.length > 0 && (hasData || !isLeadingCommentPrefix(buf))) {
        onActivity?.();
      }
      if (buf.length > maxEventChars) {
        throw new ProviderError('Model SSE event exceeds size limit', 413, false);
      }
      if (done) {
        if (buf.length > 0) {
          const out = processLine(buf);
          buf = '';
          if (out !== undefined) {
            if (Array.isArray(out)) {
              for (const ev of out) yield ev;
            } else {
              yield out;
            }
          }
        }
        const tail = takeEvent();
        if (tail) yield tail;
        finishedCleanly = true;
        return;
      }
    }
  } finally {
    abortReadReject = null;
    signal?.removeEventListener('abort', onAbort);
    if (finishedCleanly) {
      reader.releaseLock();
    } else {
      reader.cancel().catch(() => undefined);
    }
  }
}

// ---------------------------------------------------------------------------
// Shared helpers for the HTTP adapters.
// ---------------------------------------------------------------------------

export type DoneReason = Extract<StreamEvent, { type: 'done' }>['stopReason'];

/** Per-format state machine that turns SSE events into normalised stream events. */
export interface StreamDecoder {
  /** May throw ProviderError for in-stream error events. */
  push(ev: SseEvent): StreamEvent[];
  /** True once the decoder saw the format's terminal event; the driver stops reading. */
  readonly finished: boolean;
  /** Latest cumulative usage, if the adapter defers emitting it until finish. */
  readonly pendingUsage?: Usage;
  /** Optional hook returning the tool name once when the first tool call begins streaming. */
  consumeStartedToolCallName?(): string | undefined;
  /** Trailing events (e.g. pending tool calls) and the final stop reason. */
  finish(): { events: StreamEvent[]; stopReason: DoneReason };
}

export interface PreStreamFallback {
  name: string;
  applies: (error: ProviderError, body: Record<string, unknown>) => boolean;
  apply: () => void;
}

export interface DriveOptions {
  providerId: string;
  fetchImpl: FetchLike;
  url: string;
  headers: Record<string, string> | ((body: Record<string, unknown>) => Record<string, string>);
  payload?: Record<string, unknown>;
  buildPayload?: () => Record<string, unknown>;
  apiKey?: string;
  optionalParams?: readonly string[];
  adaptation?: ProviderAdaptationState;
  fallbacks?: readonly PreStreamFallback[];
  signal?: AbortSignal;
  idleTimeoutMs?: number;
  onResponseHeaders?: (headers: Headers, status: number) => void;
  onToolCallStart?: (name?: string) => void;
}

export function joinUrl(baseUrl: string, path: string): string {
  return baseUrl.replace(/\/+$/, '') + path;
}

export function isRetryableStatus(status: number, code?: string): boolean {
  if (code === 'overloaded_error') return true;
  return status >= 500 || status === 429 || status === 408;
}

export function errorMessageFromBody(text: string, status: number, apiKey?: string): string {
  const trimmed = text.trim();
  let message = `HTTP ${status}`;
  if (trimmed) {
    try {
      const j = JSON.parse(trimmed) as unknown;
      const msg = pickErrorMessage(j);
      message = msg ?? (trimmed.length > 500 ? `${trimmed.slice(0, 500)}…` : trimmed);
    } catch {
      message = trimmed.length > 500 ? `${trimmed.slice(0, 500)}…` : trimmed;
    }
  }
  return redactApiKey(message, apiKey);
}

/** Extract structured error metadata (`message`, `code`, `param`, `retryAfterMs`) with key redaction. */
export function extractErrorEnvelope(
  text: string,
  status: number,
  headers?: Headers | null,
  apiKey?: string,
): { message: string; details: ProviderErrorDetails } {
  let code: string | undefined;
  let param: string | undefined;
  const trimmed = text.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const raw = Array.isArray(parsed) ? parsed[0] : parsed;
      const j = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      const nestedResp =
        j.response && typeof j.response === 'object' ? (j.response as Record<string, unknown>) : undefined;
      const errObj =
        j.error && typeof j.error === 'object'
          ? (j.error as Record<string, unknown>)
          : nestedResp?.error && typeof nestedResp.error === 'object'
            ? (nestedResp.error as Record<string, unknown>)
            : j;
      if (typeof errObj.code === 'string' && errObj.code) code = errObj.code;
      else if (typeof errObj.code === 'number') code = String(errObj.code);
      else if (typeof errObj.type === 'string' && errObj.type && errObj.type !== 'error') code = errObj.type;
      if (typeof errObj.param === 'string' && errObj.param) param = errObj.param;
    } catch {
      // non-JSON error body
    }
  }
  const retryAfterMs = parseRetryAfterMs(headers);
  const message = errorMessageFromBody(text, status, apiKey);
  const details: ProviderErrorDetails = {
    ...(code ? { code } : {}),
    ...(param ? { param } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
  return { message, details };
}

/** Extracts a human-readable message from common error envelope shapes. */
export function pickErrorMessage(j: unknown): string | undefined {
  const raw = Array.isArray(j) ? j[0] : j;
  if (!raw || typeof raw !== 'object') return typeof raw === 'string' && raw ? raw : undefined;
  const o = raw as Record<string, unknown>;
  const err = o.error;
  if (typeof err === 'string' && err) return err;
  if (err && typeof err === 'object') {
    const m = (err as Record<string, unknown>).message;
    if (typeof m === 'string' && m) return m;
  }
  if (typeof o.message === 'string' && o.message) return o.message;
  if (typeof o.detail === 'string' && o.detail) return o.detail;
  return undefined;
}

function isAbortError(e: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  const name = (e as { name?: unknown } | null)?.name;
  return name === 'AbortError';
}

function describe(e: unknown): string {
  if (e instanceof Error) {
    const cause = (e as Error & { cause?: unknown }).cause;
    const causeMsg = cause instanceof Error ? cause.message : undefined;
    return causeMsg && causeMsg !== e.message ? `${e.message} (${causeMsg})` : e.message;
  }
  return String(e);
}

export function safeJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** A truncated stream can contain an empty placeholder or a JSON fragment. */
export function parseCompleteToolArgs(raw: string): Record<string, unknown> | undefined {
  const v = safeJson(raw);
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
}

/** Parses tool-call arguments; falls back to `{ _raw }` when the JSON is invalid or not an object. */
export function parseToolArgs(raw: string): Record<string, unknown> {
  if (raw.trim() === '') return {};
  return parseCompleteToolArgs(raw) ?? { _raw: raw };
}

let idCounter = 0;
export function makeCallId(prefix = 'call'): string {
  idCounter = (idCounter + 1) % 1_000_000;
  return `${prefix}_${Date.now().toString(36)}${idCounter.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function hasDotPath(obj: Record<string, unknown>, dotPath: string): boolean {
  let target: unknown = obj;
  for (const key of dotPath.split('.')) {
    if (!target || typeof target !== 'object') return false;
    target = (target as Record<string, unknown>)[key];
  }
  return target !== undefined;
}

/**
 * POSTs `payload` (or `buildPayload()`) as JSON with bounded pre-stream `postWithFallback`
 * retries for rejected optional params and adapter fallbacks (e.g. reasoning replay strip),
 * validates the response and feeds the SSE body through `decoder`.
 */
export async function* driveSseStream(opts: DriveOptions, decoder: StreamDecoder): AsyncGenerator<StreamEvent> {
  const { signal, providerId } = opts;
  const cancelled: StreamEvent = { type: 'done', stopReason: 'cancelled' };
  if (signal?.aborted) {
    yield cancelled;
    return;
  }

  const optionalParams = opts.optionalParams ?? [];
  const adaptation = opts.adaptation;
  const usedFallbacks = new Set<number>();
  const idleTimeoutMs = opts.idleTimeoutMs ?? 90_000;

  let res: Response | undefined;
  let completed: ReturnType<StreamDecoder['finish']>;
  let activeAttemptController: AbortController | null = null;
  let activeIdleTimer: ReturnType<typeof setTimeout> | null = null;
  let activeOnCallerAbort: (() => void) | null = null;
  let idleTimedOut = false;

  const clearAttemptGuards = () => {
    if (activeIdleTimer) {
      clearTimeout(activeIdleTimer);
      activeIdleTimer = null;
    }
    if (activeOnCallerAbort) {
      signal?.removeEventListener('abort', activeOnCallerAbort);
      activeOnCallerAbort = null;
    }
  };

  const armAttemptGuards = () => {
    clearAttemptGuards();
    idleTimedOut = false;
    const ctrl = new AbortController();
    activeAttemptController = ctrl;
    const onCallerAbort = () => ctrl.abort(signal?.reason);
    activeOnCallerAbort = onCallerAbort;
    signal?.addEventListener('abort', onCallerAbort, { once: true });
    const resetIdleTimer = () => {
      if (activeIdleTimer) clearTimeout(activeIdleTimer);
      if (idleTimeoutMs > 0) {
        activeIdleTimer = setTimeout(() => {
          idleTimedOut = true;
          ctrl.abort(new DOMException('Stream idle timeout', 'AbortError'));
        }, idleTimeoutMs);
        activeIdleTimer.unref?.();
      }
    };
    resetIdleTimer();
    return { attemptController: ctrl, resetIdleTimer };
  };

  try {
    let streamController: AbortController | null = null;
    let streamResetIdleTimer: (() => void) | null = null;

    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) {
        yield cancelled;
        return;
      }
      const rawBody = opts.buildPayload ? opts.buildPayload() : { ...(opts.payload ?? {}) };
      if (adaptation) {
        for (const dropped of adaptation.dropped) {
          deleteJsonPath(rawBody, dropped);
        }
      }
      const resolvedHeaders = typeof opts.headers === 'function' ? opts.headers(rawBody) : opts.headers;
      const reqHeaders: Record<string, string> = {};
      let hasContentType = false;
      for (const [k, v] of Object.entries(resolvedHeaders)) {
        const low = k.toLowerCase();
        // Never allow non-streaming OAuth/provider Accept headers to clobber SSE negotiation.
        if (low === 'accept') continue;
        if (low === 'content-type') hasContentType = true;
        reqHeaders[k] = v;
      }
      if (!hasContentType) {
        reqHeaders['content-type'] = 'application/json';
      }
      reqHeaders.accept = 'text/event-stream';
      const { attemptController, resetIdleTimer } = armAttemptGuards();
      try {
        res = await opts.fetchImpl(opts.url, {
          method: 'POST',
          headers: reqHeaders,
          body: JSON.stringify(rawBody),
          signal: attemptController.signal,
          redirect: 'error',
        });
        if (res.headers) {
          opts.onResponseHeaders?.(res.headers, res.status);
        }
      } catch (e) {
        clearAttemptGuards();
        if (idleTimedOut && !signal?.aborted) {
          throw new ProviderError(`Stream idle timeout after ${idleTimeoutMs}ms`, 504, true, providerId);
        }
        if (isAbortError(e, signal)) {
          yield cancelled;
          return;
        }
        const desc = redactApiKey(describe(e), opts.apiKey);
        const isRedirectErr = /unexpected redirect/i.test(desc);
        throw new ProviderError(
          isRedirectErr ? desc : `Network error: ${desc}`,
          null,
          !isRedirectErr,
          providerId,
        );
      }

      if (res.status >= 300 && res.status < 400) {
        clearAttemptGuards();
        await res.body?.cancel?.().catch(() => {});
        throw new ProviderError(
          `unexpected redirect (HTTP ${res.status})`,
          res.status,
          false,
          providerId,
        );
      }

      if (res.ok) {
        streamController = attemptController;
        streamResetIdleTimer = resetIdleTimer;
        break;
      }

      let errBodyText = '';
      try {
        const bounded = await readBoundedErrorBody(res);
        errBodyText = bounded.truncated
          ? `Model request failed (HTTP ${res.status}); error body exceeds 64 KiB`
          : bounded.text;
      } catch (e) {
        if (idleTimedOut && !signal?.aborted) {
          throw new ProviderError(`Stream idle timeout after ${idleTimeoutMs}ms`, 504, true, providerId);
        }
        if (isAbortError(e, signal)) {
          yield cancelled;
          return;
        }
      } finally {
        clearAttemptGuards();
      }
      const { message, details } = extractErrorEnvelope(errBodyText, res.status, res.headers, opts.apiKey);
      const providerErr = new ProviderError(
        message,
        res.status,
        isRetryableStatus(res.status, details.code),
        providerId,
        details,
      );

      if (attempt < MAX_PRE_STREAM_FALLBACKS && !signal?.aborted) {
        // 1) Drop a named, rejected optional parameter before touching conversation history.
        if (adaptation && optionalParams.length > 0) {
          const candidates = optionalParams.filter(
            (name) => !adaptation.dropped.has(name) && hasDotPath(rawBody, name),
          );
          const rejected = rejectedOptionalParam(
            { status: res.status, message: providerErr.message, param: providerErr.param },
            candidates,
          );
          if (rejected) {
            adaptation.dropped.add(rejected);
            continue;
          }
        }
        // 2) Try adapter fallbacks (e.g. max_tokens -> max_completion_tokens, strip replayed reasoning).
        if (opts.fallbacks && opts.fallbacks.length > 0) {
          const fbIdx = opts.fallbacks.findIndex(
            (fb, idx) => !usedFallbacks.has(idx) && fb.applies(providerErr, rawBody),
          );
          if (fbIdx >= 0) {
            usedFallbacks.add(fbIdx);
            opts.fallbacks[fbIdx]!.apply();
            continue;
          }
        }
      }

      throw providerErr;
    }

    if (!res || !streamController || !streamResetIdleTimer) {
      throw new ProviderError('Model request produced no response', null, true, providerId);
    }

    const ct = (res.headers?.get?.('content-type') ?? '').toLowerCase();
    if (ct.includes('text/html')) {
      await res.body?.cancel?.().catch(() => {});
      throw new ProviderError('Upstream returned HTML instead of an API stream', 502, true, providerId);
    }
    if (!res.body) {
      throw new ProviderError('Upstream returned an empty body', res.status, true, providerId);
    }

    // Re-arm idle timer on header receipt so body reading gets a full idleTimeoutMs window.
    streamResetIdleTimer();
    try {
      for await (const ev of parseSse(res.body, {
        signal: streamController.signal,
        onActivity: streamResetIdleTimer,
      })) {
        if (streamController.signal.aborted) break;
        for (const out of decoder.push(ev)) yield out;
        const startedName = decoder.consumeStartedToolCallName?.();
        if (startedName !== undefined) opts.onToolCallStart?.(startedName);
        if (decoder.finished) break;
      }
      if (signal?.aborted) {
        yield cancelled;
        return;
      }
      streamController.signal.throwIfAborted();
      completed = decoder.finish();
    } catch (e) {
      // Keep measured usage after a late failure without flushing partial tools.
      if (decoder.pendingUsage && !signal?.aborted) yield { type: 'usage', usage: decoder.pendingUsage };
      if (e instanceof ProviderError) {
        if (opts.apiKey && opts.apiKey.length >= 8 && e.message.includes(opts.apiKey)) {
          throw new ProviderError(
            redactApiKey(e.message, opts.apiKey),
            e.status,
            e.retryable,
            e.providerId,
            e.details,
          );
        }
        throw e;
      }
      if (idleTimedOut && !signal?.aborted) {
        throw new ProviderError(`Stream idle timeout after ${idleTimeoutMs}ms`, 504, true, providerId);
      }
      if (isAbortError(e, signal)) {
        yield cancelled;
        return;
      }
      throw new ProviderError(redactApiKey(`Stream error: ${describe(e)}`, opts.apiKey), null, true, providerId);
    }
  } finally {
    clearAttemptGuards();
    activeAttemptController = null;
  }
  const { events, stopReason } = completed;
  for (const ev of events) yield ev;
  yield { type: 'done', stopReason };
}
