import { randomUUID } from 'node:crypto';
import { check, HttpError } from './security.mjs';

const MAX_TURNS = 200;
const MAX_SPEECH_CHARS = 64 * 1024;
// Both speech providers accept this much text in one request.
const MAX_FALLBACK_CHARS = 4000;
const SENT_MESSAGES_TIMEOUT_MS = 10_000;
const aborted = () => new DOMException('Voice response cancelled', 'AbortError');
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

function observe(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? aborted());
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason ?? aborted());
    signal.addEventListener('abort', stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/**
 * Messages after the last one seen before the turn. Outline IDs are positional
 * when a conversation is reloaded, so an anchor that no longer matches by ID and
 * text (or no anchor at all) yields nothing rather than replaying old chat.
 */
function sentSince(before, after) {
  const anchor = before?.at(-1);
  if (!anchor || !after) return [];
  const index = after.findLastIndex(item => item.id === anchor.id && item.text === anchor.text);
  return index < 0 ? [] : after.slice(index + 1).filter(item => item.writer !== 'them');
}

function spokenFallback(messages) {
  const text = messages.map(item => item.text.trim()).filter(Boolean).join('\n');
  if (text.length <= MAX_FALLBACK_CHARS) return text;
  const head = text.slice(0, MAX_FALLBACK_CHARS);
  const end = Math.max(...['。', '！', '？', '. ', '! ', '? ', '\n'].map(mark => head.lastIndexOf(mark)));
  return (end >= MAX_FALLBACK_CHARS / 2 ? head.slice(0, end + 1) : head).trim();
}

/**
 * The original VoiceCallRuntime runs nudgeVoiceCall on the Bot's existing
 * scheduler/runner, with its current model, context and tools. Its plain-text
 * result belongs to that exact voice turn; no transcript polling or second LLM
 * is needed. See original voice-call-runtime.ts and shared/voice-call/record.ts.
 *
 * An abort stops delivery, not the shared Bot runner: interruptAgentRun only
 * accepts agentId and can otherwise stop unrelated work. Accepted work drains
 * before the original hang-up receipt is saved. The owner must retain this
 * object for reconnects and reject unknown/expired session IDs after restart.
 */
export class VoiceHostSession {
  constructor({ hostCall, hostEvents = null, agentId, callId = randomUUID(), modelLabel = 'Host',
    now = Date.now, requestTimeoutMs = 180_000 }) {
    check(typeof hostCall === 'function', 500, 'Host connection is required');
    check(validId(agentId) && validId(callId), 400, 'Invalid voice session');
    check(typeof modelLabel === 'string' && modelLabel.length <= 256, 400, 'Invalid model label');
    this.hostCall = hostCall;
    this.hostEvents = typeof hostEvents === 'function' ? hostEvents : null;
    this.agentId = agentId;
    this.callId = callId;
    this.modelLabel = modelLabel;
    this.now = now;
    this.requestTimeoutMs = requestTimeoutMs;
    this.startedAtMs = now();
    this.requests = new Map();
    this.turns = [];
    this.nudges = [];
    this.speechChars = 0;
    this.queue = Promise.resolve();
    this.endedAtMs = null;
    this.endPromise = null;
    this.activeTurnDelta = null;
    this.eventsAbort = null;
    this.eventsPromise = null;
  }

  ensureEventsSubscription() {
    if (!this.hostEvents || this.eventsAbort || this.endedAtMs !== null) return;
    const controller = new AbortController();
    this.eventsAbort = controller;
    const pump = async () => {
      while (!controller.signal.aborted && this.endedAtMs === null) {
        try {
          await this.hostEvents({
            signal: controller.signal,
            onEvent: (frame) => this.handleHostEvent(frame),
          });
        } catch {
          if (controller.signal.aborted || this.endedAtMs !== null) break;
        }
        if (controller.signal.aborted || this.endedAtMs !== null) break;
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 250);
          timer.unref?.();
          controller.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
        });
      }
    };
    this.eventsPromise = pump();
  }

  handleHostEvent(frame) {
    if (!frame || frame.channel !== 'voice-call-stream') return;
    const payload = frame.payload;
    if (!payload || payload.agentId !== this.agentId || payload.callId !== this.callId) return;
    const active = this.activeTurnDelta;
    if (!active || payload.turnSeq !== active.turnSeq) return;
    if (payload.type === 'text-delta' && typeof payload.delta === 'string' && payload.delta) {
      active.onDelta(payload.delta);
    }
  }

  async context({ signal } = {}) {
    return this.hostCall('readVoiceCallAgentContext', { id: this.agentId }, { signal });
  }

  /** Recent text messages in chat, or null when the Host cannot say. */
  async sentMessages() {
    try {
      const sent = await this.hostCall('readVoiceCallSentMessages', { id: this.agentId },
        { signal: AbortSignal.timeout(SENT_MESSAGES_TIMEOUT_MS) });
      return Array.isArray(sent) && sent.every(item =>
        typeof item?.id === 'string' && typeof item.text === 'string' &&
        (item.writer === undefined || typeof item.writer === 'string'))
        ? sent : null;
    } catch {
      return null;
    }
  }

  turn({ id, text, signal, onDelta } = {}) {
    check(validId(id), 400, 'Invalid voice turn ID');
    check(typeof text === 'string' && text.trim().length > 0 && text.length <= 16 * 1024,
      400, 'Invalid voice transcript');
    const existing = this.requests.get(id);
    if (existing) {
      check(existing.text === text, 409, 'Voice turn ID was already used');
      return this.observeTurn(existing, signal);
    }
    check(this.endedAtMs === null, 410, 'Voice session has ended');
    check(this.requests.size < MAX_TURNS && this.speechChars + text.length <= MAX_SPEECH_CHARS,
      413, 'Voice session transcript is full');
    if (signal?.aborted) return Promise.reject(signal.reason ?? aborted());
    this.ensureEventsSubscription();
    const request = { id, text, atMs: this.now(), cancelled: false, dispatched: false,
      onDelta: typeof onDelta === 'function' ? onDelta : null,
      cancel: new AbortController(), promise: null };
    this.requests.set(id, request);
    this.speechChars += text.length;
    request.promise = this.queue.then(() => this.execute(request));
    // Keep the outcome for retries, including uncertain network failures. A
    // failed request must never rerun an action merely because HTTP is retried.
    this.queue = request.promise.catch(() => {});
    return this.observeTurn(request, signal);
  }

  observeTurn(request, signal) {
    const onAbort = () => this.cancel(request.id);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    const response = observe(request.promise, request.cancel.signal);
    return response.finally(() => signal?.removeEventListener('abort', onAbort));
  }

  async execute(request) {
    if (request.cancelled || this.endedAtMs !== null) throw aborted();
    request.dispatched = true;
    this.turns.push({ id: request.id, speaker: 'user', text: request.text, atMs: request.atMs });
    const spokenTurns = this.turns.filter(turn => turn.speaker === 'user').map(turn => turn.text);
    const turnSeq = spokenTurns.length;
    const nudge = { id: request.id, request: request.text, atMs: request.atMs, answer: null };
    this.nudges.push(nudge);
    // Some models still answer a voice turn through SendToUser and leave no
    // plain text; that chat text is then spoken instead of leaving the caller
    // in silence. The snapshot runs beside the nudge so it adds no latency; a
    // late snapshot that already holds new messages only shortens or skips this.
    const before = this.sentMessages();
    let streamedText = '';
    this.activeTurnDelta = {
      turnSeq,
      onDelta: (delta) => {
        if (request.cancelled || this.endedAtMs !== null) return;
        streamedText += delta;
        try { request.onDelta?.(delta); } catch {}
      },
    };
    let reply;
    try {
      reply = await this.hostCall('nudgeVoiceCall', {
        id: this.agentId, callId: this.callId, request: request.text,
        spokenTurns,
        isCallerOnCall: true,
      }, { signal: AbortSignal.timeout(this.requestTimeoutMs) });
    } finally {
      this.activeTurnDelta = null;
    }
    check(reply && typeof reply === 'object', 502, 'Invalid Host voice response');
    if (reply.refusal) {
      const error = new HttpError(reply.refusal === 'agent-unavailable' ? 409 : 422,
        `Host voice request refused: ${reply.refusal}`);
      error.code = 'voice-host-refused';
      error.refusal = reply.refusal;
      throw error;
    }
    check(reply.answer === null || typeof reply.answer === 'string',
      502, 'Invalid Host voice response');
    const streamed = streamedText.trim();
    let answer = streamed || (reply.answer?.trim() ?? '');
    if (!answer && reply.isStillWorking !== true && !request.cancelled && this.endedAtMs === null)
      answer = spokenFallback(sentSince(await before, await this.sentMessages()));
    nudge.answer = answer || null;
    if (request.cancelled || this.endedAtMs !== null) throw aborted();
    check(answer || reply.isStillWorking === true, 503, 'Host returned no voice answer');
    request.answer = answer;
    return { id: request.id, text: answer, isStillWorking: reply.isStillWorking === true,
      status: answer ? 'answered' : 'working', streamed: Boolean(streamed) };
  }

  /** Record only text actually played; cancelled/generated text stays in nudges. */
  spoken(id, text) {
    const request = this.requests.get(id);
    check(request, 404, 'Voice response not found');
    check(typeof text === 'string', 400, 'Invalid spoken text');
    const compact = value => value.replace(/\s+/g, '');
    if (typeof request.answer === 'string') {
      check(
        request.answer.startsWith(text) || compact(request.answer).startsWith(compact(text)),
        400,
        'Invalid spoken text',
      );
    }
    if (!text || this.endedAtMs !== null) return;
    const turnId = `${id}-assistant`;
    const existing = this.turns.find(turn => turn.id === turnId);
    if (existing) {
      check(
        text.startsWith(existing.text) || compact(text).startsWith(compact(existing.text)),
        409,
        'Spoken text cannot shrink',
      );
      existing.text = text;
    } else this.turns.push({ id: turnId, speaker: 'assistant', text, atMs: this.now() });
  }

  cancel(id) {
    const request = this.requests.get(id);
    if (!request || request.cancelled) return false;
    request.cancelled = true;
    request.cancel.abort(aborted());
    return true;
  }

  end({ ending = 'hung-up' } = {}) {
    check(['hung-up', 'disconnected', 'failed'].includes(ending), 400, 'Invalid call ending');
    if (this.endPromise) return this.endPromise;
    this.endedAtMs = this.now();
    this.eventsAbort?.abort();
    for (const id of this.requests.keys()) this.cancel(id);
    this.endPromise = this.queue.then(async () => {
      const record = {
        callId: this.callId, agentId: this.agentId, model: this.modelLabel,
        startedAtMs: this.startedAtMs, endedAtMs: this.endedAtMs,
        durationMs: Math.max(0, this.endedAtMs - this.startedAtMs), ending,
        turns: structuredClone(this.turns), nudges: structuredClone(this.nudges),
      };
      await this.hostCall('recordVoiceCall', { record });
      return record;
    });
    return this.endPromise;
  }
}

export const createVoiceHostSession = options => new VoiceHostSession(options);
