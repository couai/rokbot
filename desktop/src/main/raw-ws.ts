import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';

/* -------------------- Minimal Zero-Dep RFC 6455 WS Client & Server -------------------- */

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_FRAME_BYTES = 32 * 1024 * 1024;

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
      if (!sock.destroyed && open) {
        const rb = Buffer.from(reason.slice(0, 100), 'utf8');
        const payload = Buffer.alloc(2 + rb.length);
        payload.writeUInt16BE(code, 0);
        rb.copy(payload, 2);
        try {
          sock.write(encodeWsFrame(0x8, payload, maskOutbound));
        } catch {
          // ignore
        }
      }
      sock.destroy();
      finishClose(code, reason);
    },
  };

  let buf = opts.head && opts.head.length > 0 ? Buffer.from(opts.head) : Buffer.alloc(0);
  let fragOpcode = 0;
  let fragChunks: Buffer[] = [];

  const parseLoop = () => {
    while (buf.length >= 2) {
      const b0 = buf[0]!;
      const b1 = buf[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const bigLen = buf.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) {
          client.close(1009, 'frame too large');
          return;
        }
        len = Number(bigLen);
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return;
      let payload = buf.subarray(offset + maskLen, offset + maskLen + len);
      if (masked) {
        const maskKey = buf.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) unmasked[i] = payload[i]! ^ maskKey[i & 3]!;
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }
      buf = buf.subarray(offset + maskLen + len);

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
        fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(fragChunks);
          const isBin = fragOpcode === 0x2;
          fragChunks = [];
          fragOpcode = 0;
          opts.onMessage?.(full, isBin);
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          opts.onMessage?.(payload, opcode === 0x2);
        } else {
          fragOpcode = opcode;
          fragChunks = [payload];
        }
      }
    }
  };

  sock.on('data', (chunk: Buffer) => {
    buf = buf.length > 0 ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
    parseLoop();
  });
  sock.on('close', () => finishClose(1006, 'closed'));
  sock.on('error', (err) => {
    opts.onError?.(err);
    finishClose(1006, err.message);
  });

  if (buf.length > 0) {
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

  const req = mod.request({
    hostname: u.hostname,
    port: u.port || (isTls ? 443 : 80),
    path: `${u.pathname}${u.search}`,
    method: 'GET',
    headers: {
      ...(opts.headers ?? {}),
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
