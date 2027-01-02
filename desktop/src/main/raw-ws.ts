import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';

/* -------------------- Minimal Zero-Dep RFC 6455 WS Client & Server -------------------- */

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const MAX_WS_FRAME_BYTES = 32 * 1024 * 1024;
export const MAX_WS_CLOSE_REASON_BYTES = 123;

/**
 * Truncates a string to at most `maxBytes` UTF-8 bytes without splitting
 * multi-byte UTF-8 sequences or valid UTF-16 surrogate pairs.
 */
export function truncateUtf8ToMaxBytes(text: string, maxBytes: number): string {
  if (!text || maxBytes <= 0) return '';
  let bytes = 0;
  let end = 0;
  while (end < text.length) {
    const code = text.charCodeAt(end);
    let step = 1;
    let cp = code;
    if (code >= 0xd800 && code <= 0xdbff && end + 1 < text.length) {
      const next = text.charCodeAt(end + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        step = 2;
      }
    }
    let cpBytes: number;
    if (cp <= 0x7f) {
      cpBytes = 1;
    } else if (cp <= 0x7ff) {
      cpBytes = 2;
    } else if (cp <= 0xffff) {
      cpBytes = 3;
    } else {
      cpBytes = 4;
    }
    if (bytes + cpBytes > maxBytes) {
      break;
    }
    bytes += cpBytes;
    end += step;
  }
  return text.slice(0, end);
}

export interface RawWsClient {
  sendText(text: string): void;
  sendBinary(data: Buffer): void;
  close(code?: number, reason?: string): void;
  readonly isOpen: boolean;
}

export function encodeWsFrame(opcode: number, payload: Buffer, maskFrame = true): Buffer {
  let header: Buffer;
  const maskBit = maskFrame ? 0x80 : 0x00;
  const mask = maskFrame ? crypto.randomBytes(4) : null;
  if (payload.length < 126) {
    header = Buffer.alloc(2 + (mask ? 4 : 0));
    header[0] = 0x80 | opcode;
    header[1] = maskBit | payload.length;
    if (mask) mask.copy(header, 2);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4 + (mask ? 4 : 0));
    header[0] = 0x80 | opcode;
    header[1] = maskBit | 126;
    header.writeUInt16BE(payload.length, 2);
    if (mask) mask.copy(header, 4);
  } else {
    header = Buffer.alloc(10 + (mask ? 4 : 0));
    header[0] = 0x80 | opcode;
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
    if (mask) mask.copy(header, 10);
  }
  if (!mask) {
    return Buffer.concat([header, payload]);
  }
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i++) {
    masked[i] = payload[i]! ^ mask[i & 3]!;
  }
  return Buffer.concat([header, masked]);
}

export class BufferedByteReader {
  private chunks: Buffer[] = [];
  private headIdx = 0;
  private headOffset = 0;
  private totalBytes = 0;

  constructor(initial?: Buffer) {
    if (initial && initial.length > 0) {
      this.chunks.push(Buffer.from(initial));
      this.totalBytes = initial.length;
    }
  }

  get length(): number {
    return this.totalBytes;
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.totalBytes += chunk.length;
  }

  peekUInt8(offset: number): number {
    let remaining = offset;
    for (let i = this.headIdx; i < this.chunks.length; i += 1) {
      const c = this.chunks[i]!;
      const start = i === this.headIdx ? this.headOffset : 0;
      const avail = c.length - start;
      if (remaining < avail) {
        return c[start + remaining]!;
      }
      remaining -= avail;
    }
    throw new RangeError(`peekUInt8 out of range: ${offset} >= ${this.totalBytes}`);
  }

  peekUInt16BE(offset: number): number {
    return ((this.peekUInt8(offset) << 8) | this.peekUInt8(offset + 1)) >>> 0;
  }

  peekBigUInt64BE(offset: number): bigint {
    let val = 0n;
    for (let i = 0; i < 8; i += 1) {
      val = (val << 8n) | BigInt(this.peekUInt8(offset + i));
    }
    return val;
  }

  consume(n: number): Buffer {
    if (n === 0) return Buffer.alloc(0);
    if (n < 0 || n > this.totalBytes) {
      throw new RangeError(`consume out of range: ${n} > ${this.totalBytes}`);
    }
    const first = this.chunks[this.headIdx]!;
    const firstAvail = first.length - this.headOffset;
    if (n <= firstAvail) {
      const out = Buffer.from(first.subarray(this.headOffset, this.headOffset + n));
      this.advance(n);
      return out;
    }
    const out = Buffer.allocUnsafe(n);
    let written = 0;
    while (written < n) {
      const cur = this.chunks[this.headIdx]!;
      const avail = cur.length - this.headOffset;
      const take = Math.min(avail, n - written);
      cur.copy(out, written, this.headOffset, this.headOffset + take);
      written += take;
      this.advance(take);
    }
    return out;
  }

  discard(n: number): void {
    if (n <= 0) return;
    if (n > this.totalBytes) {
      throw new RangeError(`discard out of range: ${n} > ${this.totalBytes}`);
    }
    this.advance(n);
  }

  clear(): void {
    this.chunks = [];
    this.headIdx = 0;
    this.headOffset = 0;
    this.totalBytes = 0;
  }

  private advance(n: number): void {
    let rem = n;
    this.totalBytes -= n;
    while (rem > 0 && this.headIdx < this.chunks.length) {
      const cur = this.chunks[this.headIdx]!;
      const avail = cur.length - this.headOffset;
      if (rem < avail) {
        this.headOffset += rem;
        rem = 0;
      } else {
        rem -= avail;
        this.headIdx += 1;
        this.headOffset = 0;
      }
    }
    if (this.totalBytes === 0) {
      this.clear();
    } else if (this.headIdx >= 32 && this.headIdx * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.headIdx);
      this.headIdx = 0;
    }
  }
}

function attachWsFrameLoop(opts: {
  sock: Duplex;
  head?: Buffer;
  maskOutbound: boolean;
  onMessage?: (data: Buffer, isBinary: boolean) => void;
  onClose: (code: number, reason: string) => void;
  onError?: (err: Error) => void;
}): RawWsClient {
  const { sock, maskOutbound } = opts;
  let open = true;
  let closed = false;

  const finishClose = (code: number, reason: string) => {
    if (closed) return;
    closed = true;
    open = false;
    opts.onClose(code, reason);
  };

  const client: RawWsClient = {
    get isOpen() {
      return open && !closed && !sock.destroyed;
    },
    sendText(text: string) {
      if (!client.isOpen) return;
      try {
        sock.write(encodeWsFrame(0x1, Buffer.from(text, 'utf8'), maskOutbound));
      } catch {
        // ignore write errors on closing socket
      }
    },
    sendBinary(data: Buffer) {
      if (!client.isOpen) return;
      try {
        sock.write(encodeWsFrame(0x2, data, maskOutbound));
      } catch {
        // ignore write errors on closing socket
      }
    },
    close(code = 1000, reason = '') {
      if (closed) return;
      const safeCode =
        code === 1000 ||
        (code >= 3000 && code <= 4999) ||
        (code >= 1001 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006)
          ? code
          : 1000;
      if (!sock.destroyed && open) {
        const safeReason = truncateUtf8ToMaxBytes(reason, MAX_WS_CLOSE_REASON_BYTES);
        const rb = Buffer.from(safeReason, 'utf8');
        const payload = Buffer.alloc(2 + rb.length);
        payload.writeUInt16BE(safeCode, 0);
        rb.copy(payload, 2);
        try {
          sock.write(encodeWsFrame(0x8, payload, maskOutbound));
        } catch {
          // ignore
        }
      }
      sock.destroy();
      finishClose(safeCode, reason);
    },
  };

  const reader = new BufferedByteReader(opts.head);
  let fragOpcode = 0;
  let fragChunks: Buffer[] = [];
  let fragBytes = 0;

  const deliverMessage = (data: Buffer, isBinary: boolean) => {
    try {
      opts.onMessage?.(data, isBinary);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      try {
        opts.onError?.(error);
      } catch {
        // ignore secondary onError failure
      }
      client.close(1011, 'message handler error');
    }
  };

  const parseLoop = () => {
    while (!closed && reader.length >= 2) {
      const b0 = reader.peekUInt8(0);
      const b1 = reader.peekUInt8(1);
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (reader.length < 4) return;
        len = reader.peekUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (reader.length < 10) return;
        const bigLen = reader.peekBigUInt64BE(2);
        if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) {
          client.close(1009, 'frame too large');
          return;
        }
        len = Number(bigLen);
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (reader.length < offset + maskLen + len) return;
      const m0 = masked ? reader.peekUInt8(offset) : 0;
      const m1 = masked ? reader.peekUInt8(offset + 1) : 0;
      const m2 = masked ? reader.peekUInt8(offset + 2) : 0;
      const m3 = masked ? reader.peekUInt8(offset + 3) : 0;
      reader.discard(offset + maskLen);
      const payload = reader.consume(len);
      if (masked) {
        const maskKey = [m0, m1, m2, m3];
        for (let i = 0; i < len; i++) payload[i] = payload[i]! ^ maskKey[i & 3]!;
      }

      if (opcode === 0x9) {
        if (client.isOpen) {
          try {
            sock.write(encodeWsFrame(0xa, payload, maskOutbound));
          } catch {
            // ignore
          }
        }
      } else if (opcode === 0xa) {
        // pong
      } else if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        sock.destroy();
        finishClose(code, reason);
        return;
      } else if (opcode === 0x0) {
        if (fragOpcode === 0) {
          client.close(1002, 'unexpected continuation frame');
          return;
        }
        fragBytes += payload.length;
        if (fragBytes > MAX_WS_FRAME_BYTES) {
          fragChunks = [];
          fragBytes = 0;
          fragOpcode = 0;
          client.close(1009, 'message too large');
          return;
        }
        fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(fragChunks);
          const isBin = fragOpcode === 0x2;
          fragChunks = [];
          fragBytes = 0;
          fragOpcode = 0;
          deliverMessage(full, isBin);
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          deliverMessage(payload, opcode === 0x2);
        } else {
          if (payload.length > MAX_WS_FRAME_BYTES) {
            fragChunks = [];
            fragBytes = 0;
            fragOpcode = 0;
            client.close(1009, 'message too large');
            return;
          }
          fragOpcode = opcode;
          fragChunks = [payload];
          fragBytes = payload.length;
        }
      }
    }
  };

  sock.on('data', (chunk: Buffer) => {
    reader.push(chunk);
    parseLoop();
  });
  sock.on('close', () => {
    reader.clear();
    fragChunks = [];
    finishClose(1006, 'closed');
  });
  sock.on('error', (err) => {
    reader.clear();
    fragChunks = [];
    opts.onError?.(err);
    finishClose(1006, err.message);
  });

  if (reader.length > 0) {
    queueMicrotask(parseLoop);
  }
  return client;
}

export function connectRawWebSocket(opts: {
  url: string;
  headers?: Record<string, string>;
  onOpen?: (client: RawWsClient) => void;
  onMessage?: (data: Buffer, isBinary: boolean) => void;
  onClose?: (code: number, reason: string) => void;
  onUpgradeRejected?: (statusCode: number) => void;
  onError?: (err: Error) => void;
}): { abort(): void } {
  const u = new URL(opts.url);
  const isTls = u.protocol === 'wss:' || u.protocol === 'https:';
  const mod = isTls ? https : http;
  const key = crypto.randomBytes(16).toString('base64');
  let activeClient: RawWsClient | null = null;
  let closed = false;

  const finishClose = (code: number, reason: string) => {
    if (closed) return;
    closed = true;
    opts.onClose?.(code, reason);
  };

  const sanitizedHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    if (/^(connection|upgrade|sec-websocket-(?:key|version|extensions|accept))$/i.test(k)) {
      continue;
    }
    sanitizedHeaders[k] = v;
  }

  const req = mod.request({
    hostname: u.hostname,
    port: u.port || (isTls ? 443 : 80),
    path: `${u.pathname}${u.search}`,
    method: 'GET',
    headers: {
      ...sanitizedHeaders,
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      'Sec-WebSocket-Key': key,
      'Sec-WebSocket-Version': '13',
    },
    timeout: 12_000,
  });

  req.on('response', (res) => {
    res.resume();
    opts.onUpgradeRejected?.(res.statusCode ?? 0);
    finishClose(1006, `HTTP ${res.statusCode ?? 0}`);
  });

  req.on('upgrade', (_res, sock, head) => {
    sock.setTimeout(0);
    activeClient = attachWsFrameLoop({
      sock,
      head,
      maskOutbound: true,
      onMessage: opts.onMessage,
      onClose: (code, reason) => finishClose(code, reason),
      onError: opts.onError,
    });
    opts.onOpen?.(activeClient);
  });

  req.on('error', (err) => {
    opts.onError?.(err);
    finishClose(1006, err.message);
  });
  req.on('timeout', () => {
    req.destroy(new Error('WebSocket upgrade timeout'));
  });
  req.end();

  return {
    abort() {
      req.destroy();
      activeClient?.close(1000, 'aborted');
    },
  };
}

/**
 * Accepts an incoming HTTP Upgrade request as a zero-dependency RFC 6455 WebSocket server connection.
 */
export function acceptRawWebSocket(
  req: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
  callbacks: {
    onMessage?: (data: Buffer, isBinary: boolean) => void;
    onClose?: (code: number, reason: string) => void;
    onError?: (err: Error) => void;
  },
): RawWsClient | null {
  const key = String(req.headers['sec-websocket-key'] ?? '').trim();
  const upgrade = String(req.headers.upgrade ?? '').toLowerCase();
  if (!key || upgrade !== 'websocket') {
    try {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
    } catch {
      // ignore
    }
    return null;
  }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n',
    ].join('\r\n'),
  );
  const maybeSock = socket as unknown as { setTimeout?: (ms: number) => void };
  if (typeof maybeSock.setTimeout === 'function') {
    maybeSock.setTimeout(0);
  }
  return attachWsFrameLoop({
    sock: socket,
    head,
    maskOutbound: false,
    onMessage: callbacks.onMessage,
    onClose: (code, reason) => callbacks.onClose?.(code, reason),
    onError: callbacks.onError,
  });
}

/* -------------------- Shared Tunnel HTTP/WS Validation & Forwarding -------------------- */

export const ALLOWED_TUNNEL_HTTP_METHODS = new Set([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
]);

export function isValidTunnelPath(reqPath: string): boolean {
  if (!reqPath.startsWith('/') || reqPath.startsWith('//')) return false;
  if (/[\s\x00-\x1f\x7f\\]/.test(reqPath)) return false;
  return true;
}

export function forwardTunnelHttpRequest(opts: {
  msg: Record<string, unknown>;
  port: number;
  offlineError: string;
  activeHttpReqs: Map<string, http.ClientRequest>;
  sendFrame: (frame: Record<string, unknown>) => void;
  extraHeaders?: Record<string, string>;
}): void {
  const { msg, port, offlineError, activeHttpReqs, sendFrame, extraHeaders } = opts;
  const reqId = String(msg.reqId ?? '');
  const method = String(msg.method ?? 'GET');
  const reqPath = String(msg.path ?? '/');

  if (!ALLOWED_TUNNEL_HTTP_METHODS.has(method)) {
    sendFrame({ type: 'http_res_error', reqId, error: 'Invalid HTTP method' });
    return;
  }
  if (!isValidTunnelPath(reqPath)) {
    sendFrame({ type: 'http_res_error', reqId, error: 'Invalid HTTP path' });
    return;
  }
  if (!port) {
    sendFrame({ type: 'http_res_error', reqId, error: offlineError });
    return;
  }

  const rawHeaders = (
    msg.headers && typeof msg.headers === 'object' && !Array.isArray(msg.headers) ? msg.headers : {}
  ) as Record<string, string | string[]>;
  const fwdHeaders: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    const lower = k.toLowerCase();
    if (
      lower === 'host' ||
      lower === 'origin' ||
      lower === 'connection' ||
      lower === 'keep-alive' ||
      lower === 'transfer-encoding' ||
      lower === 'upgrade' ||
      lower === 'proxy-connection' ||
      lower === 'content-length' ||
      lower === 'x-rokbot-local-token'
    ) {
      continue;
    }
    fwdHeaders[k] = v;
  }
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      fwdHeaders[k] = v;
    }
  }
  fwdHeaders.host = `127.0.0.1:${port}`;
  const bodyBuf = typeof msg.body === 'string' ? Buffer.from(msg.body, 'base64') : undefined;
  if (bodyBuf && bodyBuf.length > 0) {
    fwdHeaders['content-length'] = String(bodyBuf.length);
  }

  const prevReq = activeHttpReqs.get(reqId);
  if (prevReq) {
    activeHttpReqs.delete(reqId);
    prevReq.destroy();
  }

  let finished = false;
  let pReq: http.ClientRequest | null = null;
  const finishEnd = () => {
    if (finished) return;
    finished = true;
    if (pReq && activeHttpReqs.get(reqId) === pReq) {
      activeHttpReqs.delete(reqId);
    }
    sendFrame({ type: 'http_res_end', reqId });
  };
  const finishError = (errMsg: string) => {
    if (finished) return;
    finished = true;
    if (pReq && activeHttpReqs.get(reqId) === pReq) {
      activeHttpReqs.delete(reqId);
    }
    sendFrame({ type: 'http_res_error', reqId, error: errMsg });
  };

  try {
    pReq = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: fwdHeaders,
      },
      (pRes) => {
        const outHeaders: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(pRes.headers)) {
          if (v !== undefined) outHeaders[k] = v;
        }
        sendFrame({
          type: 'http_res_start',
          reqId,
          status: pRes.statusCode ?? 200,
          headers: outHeaders,
        });
        pRes.on('data', (chunk: Buffer) => {
          if (!finished) {
            sendFrame({ type: 'http_res_chunk', reqId, data: chunk.toString('base64') });
          }
        });
        pRes.on('end', finishEnd);
        pRes.on('close', () => {
          if (!finished) finishEnd();
        });
        pRes.on('error', (err) => finishError(err.message));
      },
    );
    activeHttpReqs.set(reqId, pReq);
    pReq.on('error', (err) => finishError(err.message));
    if (bodyBuf && bodyBuf.length > 0) pReq.write(bodyBuf);
    pReq.end();
  } catch (err) {
    finishError(err instanceof Error ? err.message : String(err));
  }
}
