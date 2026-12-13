// Self-hosted Connect streaming dictation (/aiserver.v1.AiService/StreamSttSSE +
// /aiserver.v1.BidiService/BidiAppend), wired to the Host's configured Speech provider.
import { check, HttpError, jsonBody, sendJson } from './security.mjs';

export const STREAM_STT_SSE_PATH = '/aiserver.v1.AiService/StreamSttSSE';
export const BIDI_APPEND_PATH = '/aiserver.v1.BidiService/BidiAppend';

const MAX_PCM_BYTES = 25 * 1024 * 1024;
const SESSION_IDLE_MS = 120_000;
const INTERIM_MIN_NEW_BYTES = 16000 * 2 * 2; // ~2s of 16kHz PCM16 mono
const INTERIM_MIN_INTERVAL_MS = 2_500;
const CONTROL_STOP = 1;
const CONTROL_CANCEL = 2;

/** Decodes one Connect 5-byte envelope `[flags:u8, len:u32be, payload]` or raw JSON body. */
export function decodeConnectRequestJson(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return {};
  if (buf.length >= 5 && (buf[0] === 0x00 || buf[0] === 0x02)) {
    const len = buf.readUInt32BE(1);
    if (5 + len <= buf.length) {
      const slice = buf.subarray(5, 5 + len).toString('utf8').trim();
      return slice ? JSON.parse(slice) : {};
    }
  }
  const text = buf.toString('utf8').trim();
  return text ? JSON.parse(text) : {};
}

/** Encodes a Connect 5-byte envelope frame (`flags=0` for message, `flags=2` for end-of-stream). */
export function encodeConnectFrame(flags, payloadObj) {
  const payload = Buffer.from(JSON.stringify(payloadObj), 'utf8');
  const header = Buffer.allocUnsafe(5);
  header[0] = flags & 0xff;
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

function readVarint(buf, pos) {
  let value = 0;
  let shift = 0;
  while (pos < buf.length) {
    const b = buf[pos++];
    value += (b & 0x7f) * (2 ** shift);
    if ((b & 0x80) === 0) return { value, pos };
    shift += 7;
    if (shift > 49) throw new HttpError(400, 'Invalid varint in SttClientWire');
  }
  throw new HttpError(400, 'Truncated varint in SttClientWire');
}

function skipField(buf, pos, wireType) {
  if (wireType === 0) return readVarint(buf, pos).pos;
  if (wireType === 1) {
    if (pos + 8 > buf.length) throw new HttpError(400, 'Truncated fixed64 in SttClientWire');
    return pos + 8;
  }
  if (wireType === 2) {
    const { value: len, pos: next } = readVarint(buf, pos);
    if (next + len > buf.length) throw new HttpError(400, 'Truncated bytes in SttClientWire');
    return next + len;
  }
  if (wireType === 5) {
    if (pos + 4 > buf.length) throw new HttpError(400, 'Truncated fixed32 in SttClientWire');
    return pos + 4;
  }
  throw new HttpError(400, 'Unsupported wire type in SttClientWire');
}

/**
 * Decodes `SttClientWire` protobuf payload:
 *   field 1 (config): { 4: sampleRateHz, 5: diarize }
 *   field 2 (audio):  { 1: pcm16 }
 *   field 3 (control): { 1: stopOrCancel (1=stop, 2=cancel) }
 */
export function parseSttClientWire(buf) {
  const out = {};
  let pos = 0;
  while (pos < buf.length) {
    const { value: tag, pos: nextPos } = readVarint(buf, pos);
    pos = nextPos;
    const fieldNo = tag >>> 3;
    const wireType = tag & 0x07;
    if (wireType !== 2) {
      pos = skipField(buf, pos, wireType);
      continue;
    }
    const { value: len, pos: start } = readVarint(buf, pos);
    const end = start + len;
    if (end > buf.length) throw new HttpError(400, 'Truncated SttClientWire submessage');
    const sub = buf.subarray(start, end);
    pos = end;

    let subPos = 0;
    if (fieldNo === 1) {
      const cfg = {};
      while (subPos < sub.length) {
        const { value: st, pos: np } = readVarint(sub, subPos);
        subPos = np;
        const sf = st >>> 3;
        const sw = st & 0x07;
        if (sw === 0) {
          const r = readVarint(sub, subPos);
          subPos = r.pos;
          if (sf === 4) cfg.sampleRateHz = r.value;
          else if (sf === 5) cfg.diarize = r.value !== 0;
        } else {
          subPos = skipField(sub, subPos, sw);
        }
      }
      out.config = cfg;
    } else if (fieldNo === 2) {
      const chunks = [];
      while (subPos < sub.length) {
        const { value: st, pos: np } = readVarint(sub, subPos);
        subPos = np;
        const sf = st >>> 3;
        const sw = st & 0x07;
        if (sf === 1 && sw === 2) {
          const r = readVarint(sub, subPos);
          if (r.pos + r.value > sub.length) throw new HttpError(400, 'Truncated pcm16 bytes');
          chunks.push(sub.subarray(r.pos, r.pos + r.value));
          subPos = r.pos + r.value;
        } else {
          subPos = skipField(sub, subPos, sw);
        }
      }
      if (chunks.length > 0) out.pcm16 = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    } else if (fieldNo === 3) {
      let ctrl = 0;
      while (subPos < sub.length) {
        const { value: st, pos: np } = readVarint(sub, subPos);
        subPos = np;
        const sf = st >>> 3;
        const sw = st & 0x07;
        if (sf === 1 && sw === 0) {
          const r = readVarint(sub, subPos);
          subPos = r.pos;
          ctrl = r.value;
        } else {
          subPos = skipField(sub, subPos, sw);
        }
      }
      out.control = ctrl;
    }
  }
  return out;
}

/** Wraps raw little-endian mono 16-bit PCM into a standard 44-byte RIFF/WAVE container. */
export function pcm16ToWav(pcmBuf, sampleRateHz = 16000) {
  const rate = Number.isInteger(sampleRateHz) && sampleRateHz >= 8000 && sampleRateHz <= 48000 ? sampleRateHz : 16000;
  const header = Buffer.allocUnsafe(44);
  const dataLen = pcmBuf.length;
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataLen, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20);  // linear PCM
  header.writeUInt16LE(1, 22);  // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28); // byte rate
  header.writeUInt16LE(2, 32);  // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataLen, 40);
  return Buffer.concat([header, pcmBuf]);
}

export class StreamingStt {
  constructor({ speech, now = () => Date.now() } = {}) {
    this.speech = speech;
    this.now = now;
    this.sessions = new Map();
  }

  #key(deviceId, requestId) {
    return `${deviceId || 'default'}:${requestId}`;
  }

  #touch(session) {
    clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      this.#closeSession(session.key, { errorMessage: 'Streaming dictation timed out' });
    }, SESSION_IDLE_MS);
    session.idleTimer.unref?.();
  }

  #ensureSession(deviceId, requestId) {
    const key = this.#key(deviceId, requestId);
    let session = this.sessions.get(key);
    if (!session) {
      session = {
        key,
        deviceId,
        requestId,
        sampleRateHz: 16000,
        chunks: [],
        totalPcmBytes: 0,
        lastInterimBytes: 0,
        lastInterimAt: 0,
        interimInFlight: false,
        stopped: false,
        pendingStop: false,
        cancelled: false,
        response: null,
        abort: new AbortController(),
        idleTimer: null,
        pendingParts: [],
        nextSeqno: 0,
      };
      this.sessions.set(key, session);
    }
    this.#touch(session);
    return session;
  }

  #writeFrame(session, flags, obj) {
    const res = session.response;
    if (!res || res.writableEnded || res.destroyed) return false;
    try {
      res.write(encodeConnectFrame(flags, obj));
      return true;
    } catch {
      return false;
    }
  }

  #closeSession(key, { errorCode, errorMessage } = {}) {
    const session = this.sessions.get(key);
    if (!session) return;
    this.sessions.delete(key);
    clearTimeout(session.idleTimer);
    session.abort.abort();
    const res = session.response;
    if (res && !res.writableEnded && !res.destroyed) {
      const endObj = errorMessage
        ? { error: { code: errorCode || 'aborted', message: errorMessage } }
        : {};
      try {
        res.write(encodeConnectFrame(0x02, endObj));
      } catch {}
      try {
        res.end();
      } catch {}
    }
  }

  async #maybeEmitInterim(session) {
    if (!session.response || session.stopped || session.cancelled || session.interimInFlight) return;
    const cfg = this.speech?.publicConfig?.();
    if (!cfg?.enabled) return;
    if (session.totalPcmBytes - session.lastInterimBytes < INTERIM_MIN_NEW_BYTES) return;
    const t = this.now();
    if (t - session.lastInterimAt < INTERIM_MIN_INTERVAL_MS) return;

    session.interimInFlight = true;
    const snapshotBytes = session.totalPcmBytes;
    try {
      const wav = pcm16ToWav(Buffer.concat(session.chunks), session.sampleRateHz);
      const res = await this.speech.transcribe(
        { audioBase64: wav.toString('base64'), mimeType: 'audio/wav' },
        session.abort.signal,
      );
      if (session.stopped || session.cancelled) return;
      const text = typeof res?.text === 'string' ? res.text.trim() : '';
      if (text) {
        this.#writeFrame(session, 0x00, {
          text,
          isFinal: false,
          turns: [{ text, isFinal: false }],
        });
      }
      session.lastInterimBytes = snapshotBytes;
      session.lastInterimAt = this.now();
    } catch {
      // Partial failures are non-fatal; final transcription handles completion or errors.
    } finally {
      session.interimInFlight = false;
    }
  }

  async #finalizeStop(session) {
    if (session.stopped) return;
    session.stopped = true;
    try {
      if (session.totalPcmBytes === 0) {
        this.#writeFrame(session, 0x00, {
          text: '',
          isFinal: true,
          turns: [],
        });
        this.#closeSession(session.key);
        return;
      }
      const wav = pcm16ToWav(Buffer.concat(session.chunks), session.sampleRateHz);
      const res = await this.speech.transcribe(
        { audioBase64: wav.toString('base64'), mimeType: 'audio/wav' },
        session.abort.signal,
      );
      if (session.cancelled) return;
      const text = typeof res?.text === 'string' ? res.text.trim() : '';
      this.#writeFrame(session, 0x00, {
        text,
        isFinal: true,
        turns: text ? [{ text, isFinal: true }] : [],
      });
      this.#closeSession(session.key);
    } catch (error) {
      if (session.cancelled) return;
      const code = error?.status === 503 ? 'failed_precondition' : 'internal';
      this.#closeSession(session.key, {
        errorCode: code,
        errorMessage: error?.message || 'Speech recognition failed',
      });
    }
  }

  /** Handles POST /aiserver.v1.AiService/StreamSttSSE (Connect server stream). */
  async handleStream(request, response, { deviceId } = {}) {
    const chunks = [];
    let total = 0;
    for await (const c of request) {
      total += c.length;
      check(total <= 64 * 1024, 413, 'Request too large');
      chunks.push(c);
    }
    let body = {};
    try {
      body = decodeConnectRequestJson(Buffer.concat(chunks));
    } catch {
      throw new HttpError(400, 'Invalid StreamSttSSE payload');
    }
    const requestId = typeof body?.requestId === 'string' ? body.requestId.trim() : '';
    check(requestId.length > 0 && requestId.length <= 128, 400, 'Invalid requestId');

    const session = this.#ensureSession(deviceId, requestId);
    session.response = response;
    response.writeHead(200, {
      'content-type': 'application/connect+json',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
    });
    const onClose = () => {
      session.cancelled = true;
      this.#closeSession(session.key);
    };
    response.once('close', onClose);
    this.#writeFrame(session, 0x00, { sessionStarted: true, turns: [] });
    if (session.pendingStop && !session.stopped) {
      session.pendingStop = false;
      await this.#finalizeStop(session);
    }
  }

  /** Handles POST /aiserver.v1.BidiService/BidiAppend. */
  async handleAppend(request, response, { deviceId } = {}) {
    const body = await jsonBody(request, 8 * 1024 * 1024);
    const requestId = typeof body?.requestId === 'string' ? body.requestId.trim() : '';
    check(requestId.length > 0 && requestId.length <= 128, 400, 'Invalid requestId');
    const b64 = typeof body?.dataBinary === 'string' ? body.dataBinary.trim() : '';
    check(b64.length > 0, 400, 'Invalid dataBinary');
    const wire = parseSttClientWire(Buffer.from(b64, 'base64'));
    const session = this.#ensureSession(deviceId, requestId);

    if (wire.config?.sampleRateHz) {
      session.sampleRateHz = wire.config.sampleRateHz;
    }
    if (wire.pcm16 && wire.pcm16.length > 0) {
      check(session.totalPcmBytes + wire.pcm16.length <= MAX_PCM_BYTES, 413, 'Audio exceeds 25 MB');
      session.chunks.push(wire.pcm16);
      session.totalPcmBytes += wire.pcm16.length;
    }
    if (wire.control === CONTROL_CANCEL) {
      session.cancelled = true;
      this.#closeSession(session.key);
      return sendJson(response, 200, {});
    }
    if (wire.control === CONTROL_STOP) {
      if (session.response) {
        void this.#finalizeStop(session);
      } else {
        session.pendingStop = true;
      }
      return sendJson(response, 200, {});
    }
    void this.#maybeEmitInterim(session);
    return sendJson(response, 200, {});
  }

  close() {
    for (const key of [...this.sessions.keys()]) {
      this.#closeSession(key, { errorCode: 'aborted', errorMessage: 'Server shutting down' });
    }
  }
}
