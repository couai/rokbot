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

export async function* parseSse(
  body: ReadableStream<Uint8Array>,
  opts: { maxEventChars?: number } = {},
): AsyncGenerator<SseEvent> {
  const maxEventChars = opts.maxEventChars ?? MAX_SSE_EVENT_CHARS;
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  let dataLines: string[] = [];
  let hasData = false;
  let bufferedChars = 0;
  let eventName: string | undefined;
  let lastId: string | undefined;

  const takeEvent = (): SseEvent | undefined => {
    const ev: SseEvent | undefined = hasData ? { data: dataLines.join('\n') } : undefined;
    if (ev) {
      if (eventName !== undefined && eventName !== '') ev.event = eventName;
      if (lastId !== undefined) ev.id = lastId;
    }
    dataLines = [];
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
  const processLine = (line: string): SseEvent[] => {
    if (line === '') {
      if (gluedLinePending) {
        gluedLinePending = false;
        return [];
      }
      const ev = takeEvent();
      return ev ? [ev] : [];
    }
    if (line.charCodeAt(0) === 58 /* ':' */) return [];
    if (!hasData && line.startsWith('data:')) {
      const gluedFrames = splitGluedDataLine(line);
      if (gluedFrames) {
        gluedLinePending = true;
        return gluedFrames.map((data) => ({
          data,
          ...(eventName !== undefined && eventName !== '' ? { event: eventName } : {}),
          ...(lastId !== undefined ? { id: lastId } : {}),
        }));
      }
    }
    gluedLinePending = false;
    const colon = line.indexOf(':');
    let field: string;
    let value: string;
    if (colon === -1) {
      field = line;
      value = '';
    } else {
      field = line.slice(0, colon);
      value = line.slice(colon + 1);
      if (value.charCodeAt(0) === 32 /* ' ' */) value = value.slice(1);
    }
    switch (field) {
      case 'data':
        bufferedChars += line.length + 1;
        if (bufferedChars > maxEventChars) {
          throw new ProviderError('Model SSE event exceeds size limit', 413, false);
        }
        dataLines.push(value);
        hasData = true;
        break;
      case 'event':
        eventName = value;
        break;
      case 'id':
        if (!value.includes('\0')) lastId = value;
        break;
      default:
        break;
    }
    return [];
  };

  let finishedCleanly = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buf += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let start = 0;
      for (let i = 0; i < buf.length; i++) {
        const c = buf.charCodeAt(i);
        if (c !== 10 && c !== 13) continue;
        // A trailing CR may be the first half of a CRLF split across chunks: wait for more.
        if (c === 13 && i === buf.length - 1 && !done) break;
        const line = buf.slice(start, i);
        if (c === 13 && buf.charCodeAt(i + 1) === 10) i++;
        start = i + 1;
        const evs = processLine(line);
        for (const ev of evs) yield ev;
      }
      buf = buf.slice(start);
      if (buf.length > maxEventChars) {
        throw new ProviderError('Model SSE event exceeds size limit', 413, false);
      }
      if (done) {
        if (buf.length > 0) {
          const evs = processLine(buf);
          buf = '';
          for (const ev of evs) yield ev;
        }
        const tail = takeEvent();
        if (tail) yield tail;
        finishedCleanly = true;
        return;
      }
    }
  } finally {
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
      const j = JSON.parse(trimmed) as Record<string, unknown>;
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
  if (!j || typeof j !== 'object') return typeof j === 'string' && j ? j : undefined;
  const o = j as Record<string, unknown>;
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

/** Parses tool-call arguments; falls back to `{ _raw }` when the JSON is invalid or not an object. */
export function parseToolArgs(raw: string): Record<string, unknown> {
  if (raw.trim() === '') return {};
  const v = safeJson(raw);
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  return { _raw: raw };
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

  let res: Response | undefined;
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
    try {
      res = await opts.fetchImpl(opts.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...resolvedHeaders },
        body: JSON.stringify(rawBody),
        signal,
      });
    } catch (e) {
      if (isAbortError(e, signal)) {
        yield cancelled;
        return;
      }
      throw new ProviderError(`Network error: ${describe(e)}`, null, true, providerId);
    }

    if (res.ok) break;

    let errBodyText = '';
    try {
      const bounded = await readBoundedErrorBody(res);
      errBodyText = bounded.truncated
        ? `Model request failed (HTTP ${res.status}); error body exceeds 64 KiB`
        : bounded.text;
    } catch (e) {
      if (isAbortError(e, signal)) {
        yield cancelled;
        return;
      }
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

  if (!res) {
    throw new ProviderError('Model request produced no response', null, true, providerId);
  }

  const ct = (res.headers?.get?.('content-type') ?? '').toLowerCase();
  if (ct.includes('text/html')) {
    throw new ProviderError('Upstream returned HTML instead of an API stream', 502, true, providerId);
  }
  if (!res.body) {
    throw new ProviderError('Upstream returned an empty body', res.status, true, providerId);
  }

  const idleTimeoutMs = opts.idleTimeoutMs ?? 90_000;
  let idleTimedOut = false;
  const combinedController = new AbortController();
  const onCallerAbort = () => combinedController.abort();
  signal?.addEventListener('abort', onCallerAbort, { once: true });

  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (idleTimeoutMs > 0) {
      idleTimer = setTimeout(() => {
        idleTimedOut = true;
        combinedController.abort();
      }, idleTimeoutMs);
    }
  };
  resetIdleTimer();

  try {
    for await (const ev of parseSse(res.body)) {
      resetIdleTimer();
      if (combinedController.signal.aborted) break;
      for (const out of decoder.push(ev)) yield out;
      if (decoder.finished) break;
    }
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    if (idleTimedOut && !signal?.aborted) {
      throw new ProviderError(`Stream idle timeout after ${idleTimeoutMs}ms`, 504, true, providerId);
    }
    if (isAbortError(e, signal)) {
      yield cancelled;
      return;
    }
    throw new ProviderError(`Stream error: ${describe(e)}`, null, true, providerId);
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    signal?.removeEventListener('abort', onCallerAbort);
  }

  if (idleTimedOut && !signal?.aborted) {
    throw new ProviderError(`Stream idle timeout after ${idleTimeoutMs}ms`, 504, true, providerId);
  }
  if (signal?.aborted) {
    yield cancelled;
    return;
  }
  const { events, stopReason } = decoder.finish();
  for (const ev of events) yield ev;
  yield { type: 'done', stopReason };
}
