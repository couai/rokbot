import crypto from 'node:crypto';
import os from 'node:os';
import type { Duplex } from 'node:stream';

// Standard FIPS 46-3 DES tables for RFC 6143 VncAuth (type 2) without OpenSSL legacy provider.
const DES_IP = [
  58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4,
  62, 54, 46, 38, 30, 22, 14, 6, 64, 56, 48, 40, 32, 24, 16, 8,
  57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3,
  61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7,
];
const DES_FP = [
  40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31,
  38, 6, 46, 14, 54, 22, 62, 30, 37, 5, 45, 13, 53, 21, 61, 29,
  36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43, 11, 51, 19, 59, 27,
  34, 2, 42, 10, 50, 18, 58, 26, 33, 1, 41, 9, 49, 17, 57, 25,
];
const DES_E = [
  32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9,
  8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16, 17,
  16, 17, 18, 19, 20, 21, 20, 21, 22, 23, 24, 25,
  24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1,
];
const DES_P = [
  16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10,
  2, 8, 24, 14, 32, 27, 3, 9, 19, 13, 30, 6, 22, 11, 4, 25,
];
const DES_PC1 = [
  57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18,
  10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60, 52, 44, 36,
  63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22,
  14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 28, 20, 12, 4,
];
const DES_PC2 = [
  14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10,
  23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2,
  41, 52, 31, 37, 47, 55, 30, 40, 51, 45, 33, 48,
  44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32,
];
const DES_SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];
const DES_S = [
  [
    14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7,
    0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8,
    4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0,
    15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13,
  ],
  [
    15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10,
    3, 13, 4, 7, 15, 2, 8, 14, 12, 0, 1, 10, 6, 9, 11, 5,
    0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15,
    13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9,
  ],
  [
    10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8,
    13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1,
    13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7,
    1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12,
  ],
  [
    7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15,
    13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9,
    10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4,
    3, 15, 0, 6, 10, 1, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14,
  ],
  [
    2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9,
    14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6,
    4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14,
    11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3,
  ],
  [
    12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11,
    10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8,
    9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6,
    4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13,
  ],
  [
    4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1,
    13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6,
    1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2,
    6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12,
  ],
  [
    13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7,
    1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2,
    7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8,
    2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11,
  ],
];

function getBit(buf: Uint8Array, pos1: number): number {
  const idx = pos1 - 1;
  return (buf[idx >>> 3]! >>> (7 - (idx & 7))) & 1;
}

function permuteBits(input: Uint8Array, table: number[]): Buffer {
  const out = Buffer.alloc(Math.ceil(table.length / 8));
  for (let i = 0; i < table.length; i++) {
    if (getBit(input, table[i]!)) {
      out[i >>> 3]! |= 1 << (7 - (i & 7));
    }
  }
  return out;
}

function reverseByteBits(b: number): number {
  let out = 0;
  for (let i = 0; i < 8; i++) {
    out = (out << 1) | ((b >>> i) & 1);
  }
  return out & 0xff;
}

function buildDesSubkeys(key8: Uint8Array): Buffer[] {
  const pc1 = permuteBits(key8, DES_PC1);
  let c = 0;
  let d = 0;
  for (let i = 0; i < 28; i++) c = (c << 1) | getBit(pc1, i + 1);
  for (let i = 0; i < 28; i++) d = (d << 1) | getBit(pc1, i + 29);

  const subkeys: Buffer[] = [];
  for (let round = 0; round < 16; round++) {
    const s = DES_SHIFTS[round]!;
    c = ((c << s) | (c >>> (28 - s))) & 0x0fffffff;
    d = ((d << s) | (d >>> (28 - s))) & 0x0fffffff;
    const cd = Buffer.alloc(7);
    for (let i = 0; i < 28; i++) {
      if ((c >>> (27 - i)) & 1) cd[i >>> 3]! |= 1 << (7 - (i & 7));
    }
    for (let i = 0; i < 28; i++) {
      const bitIdx = 28 + i;
      if ((d >>> (27 - i)) & 1) cd[bitIdx >>> 3]! |= 1 << (7 - (bitIdx & 7));
    }
    subkeys.push(permuteBits(cd, DES_PC2));
  }
  return subkeys;
}

function desEncryptBlock(block8: Uint8Array, subkeys: Buffer[]): Buffer {
  const ip = permuteBits(block8, DES_IP);
  let l = ip.readUInt32BE(0);
  let r = ip.readUInt32BE(4);
  const rBuf = Buffer.alloc(4);
  const sOut = Buffer.alloc(4);

  for (let round = 0; round < 16; round++) {
    rBuf.writeUInt32BE(r >>> 0, 0);
    const expanded = permuteBits(rBuf, DES_E);
    const sk = subkeys[round]!;
    for (let i = 0; i < 6; i++) expanded[i]! ^= sk[i]!;

    sOut.fill(0);
    for (let box = 0; box < 8; box++) {
      const off = box * 6;
      const b0 = getBit(expanded, off + 1);
      const b1 = getBit(expanded, off + 2);
      const b2 = getBit(expanded, off + 3);
      const b3 = getBit(expanded, off + 4);
      const b4 = getBit(expanded, off + 5);
      const b5 = getBit(expanded, off + 6);
      const row = (b0 << 1) | b5;
      const col = (b1 << 3) | (b2 << 2) | (b3 << 1) | b4;
      const val = DES_S[box]![(row << 4) | col]!;
      const outByte = box >>> 1;
      if ((box & 1) === 0) {
        sOut[outByte] = (val << 4) & 0xf0;
      } else {
        sOut[outByte]! |= val & 0x0f;
      }
    }

    const fOut = permuteBits(sOut, DES_P).readUInt32BE(0);
    const nextR = (l ^ fOut) >>> 0;
    l = r >>> 0;
    r = nextR;
  }

  const preOut = Buffer.alloc(8);
  preOut.writeUInt32BE(r >>> 0, 0);
  preOut.writeUInt32BE(l >>> 0, 4);
  return permuteBits(preOut, DES_FP);
}

/**
 * Encrypt a 16-byte RFB VncAuth (security type 2) challenge using the RFC 6143 §7.2.2
 * bit-reversed DES-ECB scheme. Works without OpenSSL's legacy provider.
 */
export function encryptVncDesChallenge(challenge16: Buffer, password: string): Buffer {
  if (challenge16.length !== 16) {
    throw new Error(`Expected 16-byte VNC challenge, got ${challenge16.length}`);
  }
  const pwBytes = Buffer.from(password, 'utf8');
  const key = Buffer.alloc(8);
  for (let i = 0; i < 8; i++) {
    key[i] = reverseByteBits(i < pwBytes.length ? pwBytes[i]! : 0);
  }
  const subkeys = buildDesSubkeys(key);
  const block0 = desEncryptBlock(challenge16.subarray(0, 8), subkeys);
  const block1 = desEncryptBlock(challenge16.subarray(8, 16), subkeys);
  return Buffer.concat([block0, block1]);
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    e >>= 1n;
    b = (b * b) % mod;
  }
  return result;
}

function bigintToFixedBuf(n: bigint, len: number): Buffer {
  const hex = n.toString(16).padStart(len * 2, '0');
  if (hex.length > len * 2) {
    return Buffer.from(hex.slice(hex.length - len * 2), 'hex');
  }
  return Buffer.from(hex, 'hex');
}

/**
 * Compute Apple Remote Desktop (ARD / security type 30) DH + MD5 + AES-128-ECB credentials.
 * Matches macOS `screensharingd` and noVNC's `_negotiateARDAuthAsync`.
 */
export function encryptArdCredentials(opts: {
  generator: Buffer;
  keyLength: number;
  prime: Buffer;
  serverPublicKey: Buffer;
  username: string;
  password: string;
}): { encrypted: Buffer; clientPublicKey: Buffer } {
  const { generator, keyLength, prime, serverPublicKey, username, password } = opts;
  if (keyLength < 16 || keyLength > 2048 || prime.length !== keyLength || serverPublicKey.length !== keyLength) {
    throw new Error(`Invalid ARD DH key length: ${keyLength}`);
  }
  const g = BigInt(generator.readUInt16BE(0));
  const p = BigInt(`0x${prime.toString('hex')}`);
  const serverPub = BigInt(`0x${serverPublicKey.toString('hex')}`);
  if (p <= 3n) {
    throw new Error('Invalid ARD DH prime');
  }
  const priv = (BigInt(`0x${crypto.randomBytes(keyLength).toString('hex')}`) % (p - 2n)) + 2n;
  const clientPublicKey = bigintToFixedBuf(modPow(g, priv, p), keyLength);
  const sharedKey = bigintToFixedBuf(modPow(serverPub, priv, p), keyLength);

  const creds = crypto.randomBytes(128);
  const userBuf = Buffer.from(username, 'utf8').subarray(0, 63);
  const passBuf = Buffer.from(password, 'utf8').subarray(0, 63);
  userBuf.copy(creds, 0);
  creds[userBuf.length] = 0;
  passBuf.copy(creds, 64);
  creds[64 + passBuf.length] = 0;

  const aesKey = crypto.createHash('md5').update(sharedKey).digest();
  const cipher = crypto.createCipheriv('aes-128-ecb', aesKey, null);
  cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(creds), cipher.final()]);
  return { encrypted, clientPublicKey };
}

function encodeWsFrame(opcode: number, payload: Buffer, masked: boolean): Buffer {
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen += 2;
  else if (len > 0xffff) headerLen += 8;
  if (masked) headerLen += 4;

  const frame = Buffer.alloc(headerLen + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  let offset = 2;
  if (len < 126) {
    frame[1] = (masked ? 0x80 : 0) | len;
  } else if (len <= 0xffff) {
    frame[1] = (masked ? 0x80 : 0) | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = (masked ? 0x80 : 0) | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  if (masked) {
    const mask = crypto.randomBytes(4);
    mask.copy(frame, offset);
    offset += 4;
    for (let i = 0; i < len; i++) {
      frame[offset + i] = payload[i]! ^ mask[i & 3]!;
    }
  } else if (len > 0) {
    payload.copy(frame, offset);
  }
  return frame;
}

class WsRfbStream {
  private rawBuf: Buffer;
  private payloadBuf: Buffer = Buffer.alloc(0);
  private waiters: Array<{ need: number; resolve: (buf: Buffer) => void; reject: (err: Error) => void }> = [];
  private closedError: Error | null = null;
  private detached = false;
  private currentOpcode = 0x2;
  private readonly onData = (chunk: Buffer): void => {
    if (this.detached) return;
    this.rawBuf = this.rawBuf.length === 0 ? chunk : Buffer.concat([this.rawBuf, chunk]);
    this.pumpFrames();
    this.flushWaiters();
  };
  private readonly onClose = (): void => {
    this.fail(new Error('WebSocket closed during RFB handshake'));
  };
  private readonly onError = (err: Error): void => {
    this.fail(err);
  };

  constructor(
    private readonly socket: Duplex,
    initialHead: Buffer,
    private readonly maskOutgoing: boolean,
  ) {
    this.rawBuf = initialHead.length > 0 ? Buffer.from(initialHead) : Buffer.alloc(0);
    this.socket.on('data', this.onData);
    this.socket.on('close', this.onClose);
    this.socket.on('end', this.onClose);
    this.socket.on('error', this.onError);
    if (this.rawBuf.length > 0) {
      this.pumpFrames();
    }
  }

  sendBinary(payload: Buffer): void {
    if (!this.socket.destroyed) {
      this.socket.write(encodeWsFrame(0x2, payload, this.maskOutgoing));
    }
  }

  readRfbBytes(n: number): Promise<Buffer> {
    if (n === 0) return Promise.resolve(Buffer.alloc(0));
    if (this.payloadBuf.length >= n) {
      const out = this.payloadBuf.subarray(0, n);
      this.payloadBuf = this.payloadBuf.subarray(n);
      return Promise.resolve(out);
    }
    if (this.closedError) {
      return Promise.reject(this.closedError);
    }
    return new Promise<Buffer>((resolve, reject) => {
      this.waiters.push({ need: n, resolve, reject });
    });
  }

  detach(): { extraPayload: Buffer; extraRaw: Buffer } {
    this.detached = true;
    this.socket.removeListener('data', this.onData);
    this.socket.removeListener('close', this.onClose);
    this.socket.removeListener('end', this.onClose);
    this.socket.removeListener('error', this.onError);
    const out = { extraPayload: this.payloadBuf, extraRaw: this.rawBuf };
    this.payloadBuf = Buffer.alloc(0);
    this.rawBuf = Buffer.alloc(0);
    return out;
  }

  private fail(err: Error): void {
    if (this.detached || this.closedError) return;
    this.closedError = err;
    const pending = this.waiters.splice(0, this.waiters.length);
    for (const w of pending) w.reject(err);
  }

  private pumpFrames(): void {
    while (!this.detached && this.rawBuf.length >= 2) {
      const b0 = this.rawBuf[0]!;
      const b1 = this.rawBuf[1]!;
      const opcode = b0 & 0x0f;
      const isMasked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let headerLen = 2;

      if (len === 126) {
        if (this.rawBuf.length < 4) return;
        len = this.rawBuf.readUInt16BE(2);
        headerLen = 4;
      } else if (len === 127) {
        if (this.rawBuf.length < 10) return;
        const bigLen = this.rawBuf.readBigUInt64BE(2);
        if (bigLen > BigInt(16 * 1024 * 1024)) {
          this.fail(new Error('WebSocket frame exceeds handshake limit'));
          return;
        }
        len = Number(bigLen);
        headerLen = 10;
      }

      const maskLen = isMasked ? 4 : 0;
      const frameEnd = headerLen + maskLen + len;
      if (this.rawBuf.length < frameEnd) return;

      let payload: Buffer;
      if (isMasked) {
        const mask = this.rawBuf.subarray(headerLen, headerLen + 4);
        payload = Buffer.alloc(len);
        const start = headerLen + 4;
        for (let i = 0; i < len; i++) {
          payload[i] = this.rawBuf[start + i]! ^ mask[i & 3]!;
        }
      } else {
        payload = Buffer.from(this.rawBuf.subarray(headerLen, frameEnd));
      }
      this.rawBuf = this.rawBuf.subarray(frameEnd);

      if (opcode === 0x8) {
        this.fail(new Error('WebSocket peer closed'));
        return;
      }
      if (opcode === 0x9) {
        if (!this.socket.destroyed) {
          this.socket.write(encodeWsFrame(0xA, payload, this.maskOutgoing));
        }
        continue;
      }
      if (opcode === 0xA) {
        continue;
      }
      if (opcode === 0x2 || opcode === 0x1) {
        this.currentOpcode = opcode;
        this.payloadBuf = this.payloadBuf.length === 0 ? payload : Buffer.concat([this.payloadBuf, payload]);
      } else if (opcode === 0x0 && (this.currentOpcode === 0x2 || this.currentOpcode === 0x1)) {
        this.payloadBuf = this.payloadBuf.length === 0 ? payload : Buffer.concat([this.payloadBuf, payload]);
      }
    }
  }

  private flushWaiters(): void {
    while (this.waiters.length > 0 && this.payloadBuf.length >= this.waiters[0]!.need) {
      const w = this.waiters.shift()!;
      const out = this.payloadBuf.subarray(0, w.need);
      this.payloadBuf = this.payloadBuf.subarray(w.need);
      w.resolve(out);
    }
  }
}

function encodeRfbSecurityFailure(reason: string): Buffer {
  const reasonBuf = Buffer.from(reason, 'utf8');
  const out = Buffer.alloc(8 + reasonBuf.length);
  out.writeUInt32BE(1, 0);
  out.writeUInt32BE(reasonBuf.length, 4);
  reasonBuf.copy(out, 8);
  return out;
}

/**
 * Terminate upstream RFB authentication (Apple ARD type 30, RFC 6143 VncAuth type 2, or None type 1)
 * over already-upgraded WebSocket sockets while presenting passwordless SecurityTypeNone (1) to the
 * downstream browser noVNC client. After authentication succeeds, pipes raw WebSocket bytes both ways.
 * Never logs or exposes the password.
 */
export async function bridgeWebSocketRfbAuth(opts: {
  clientSocket: Duplex;
  clientHead: Buffer;
  upstreamSocket: Duplex;
  upstreamHead: Buffer;
  username?: string;
  password: string;
  handshakeTimeoutMs?: number;
  onError?: (msg: string) => void;
}): Promise<boolean> {
  const timeoutMs = opts.handshakeTimeoutMs ?? 15_000;
  const clientWs = new WsRfbStream(opts.clientSocket, opts.clientHead, false);
  const upstreamWs = new WsRfbStream(opts.upstreamSocket, opts.upstreamHead, true);

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    opts.clientSocket.destroy();
    opts.upstreamSocket.destroy();
  }, timeoutMs);
  timer.unref?.();

  try {
    // Run downstream (offer SecurityTypeNone) & upstream (authenticate) RFB 3.8 handshakes in parallel.
    const downstreamTask = (async (): Promise<void> => {
      clientWs.sendBinary(Buffer.from('RFB 003.008\n', 'ascii'));
      await clientWs.readRfbBytes(12);
      clientWs.sendBinary(Buffer.from([0x01, 0x01]));
      const choice = (await clientWs.readRfbBytes(1))[0];
      if (choice !== 1) {
        throw new Error(`Downstream client declined SecurityTypeNone (got ${choice})`);
      }
    })();

    const upstreamTask = (async (): Promise<{ ok: true } | { ok: false; reason: string }> => {
      await upstreamWs.readRfbBytes(12);
      upstreamWs.sendBinary(Buffer.from('RFB 003.008\n', 'ascii'));
      const numTypes = (await upstreamWs.readRfbBytes(1))[0] ?? 0;
      if (numTypes === 0) {
        const lenBuf = await upstreamWs.readRfbBytes(4);
        const rLen = Math.min(4096, lenBuf.readUInt32BE(0));
        const rText = rLen > 0 ? (await upstreamWs.readRfbBytes(rLen)).toString('utf8') : 'upstream refused connection';
        return { ok: false, reason: rText };
      }
      const types = [...(await upstreamWs.readRfbBytes(numTypes))];
      const explicitUser = (opts.username ?? '').trim();

      if (types.includes(1)) {
        upstreamWs.sendBinary(Buffer.from([1]));
      } else if (explicitUser && types.includes(30)) {
        upstreamWs.sendBinary(Buffer.from([30]));
        const header = await upstreamWs.readRfbBytes(4);
        const generator = header.subarray(0, 2);
        const keyLength = header.readUInt16BE(2);
        const prime = await upstreamWs.readRfbBytes(keyLength);
        const serverPublicKey = await upstreamWs.readRfbBytes(keyLength);
        const { encrypted, clientPublicKey } = encryptArdCredentials({
          generator,
          keyLength,
          prime,
          serverPublicKey,
          username: explicitUser,
          password: opts.password,
        });
        upstreamWs.sendBinary(Buffer.concat([encrypted, clientPublicKey]));
      } else if (types.includes(2)) {
        upstreamWs.sendBinary(Buffer.from([2]));
        const challenge = await upstreamWs.readRfbBytes(16);
        const response = encryptVncDesChallenge(challenge, opts.password);
        upstreamWs.sendBinary(response);
      } else if (types.includes(30)) {
        const fallbackUser = os.userInfo().username;
        upstreamWs.sendBinary(Buffer.from([30]));
        const header = await upstreamWs.readRfbBytes(4);
        const generator = header.subarray(0, 2);
        const keyLength = header.readUInt16BE(2);
        const prime = await upstreamWs.readRfbBytes(keyLength);
        const serverPublicKey = await upstreamWs.readRfbBytes(keyLength);
        const { encrypted, clientPublicKey } = encryptArdCredentials({
          generator,
          keyLength,
          prime,
          serverPublicKey,
          username: fallbackUser,
          password: opts.password,
        });
        upstreamWs.sendBinary(Buffer.concat([encrypted, clientPublicKey]));
      } else {
        return { ok: false, reason: `No supported VNC auth scheme (server offered [${types.join(',')}])` };
      }

      const resultBuf = await upstreamWs.readRfbBytes(4);
      const code = resultBuf.readUInt32BE(0);
      if (code === 0) {
        return { ok: true };
      }
      let reason = 'VNC authentication rejected';
      try {
        const lenBuf = await Promise.race([
          upstreamWs.readRfbBytes(4),
          new Promise<Buffer>((_, rej) => setTimeout(() => rej(new Error('timeout')), 1500)),
        ]);
        const rLen = Math.min(4096, lenBuf.readUInt32BE(0));
        if (rLen > 0) {
          reason = (await upstreamWs.readRfbBytes(rLen)).toString('utf8');
        }
      } catch {
        // Upstream may close immediately without sending a reason string.
      }
      return { ok: false, reason };
    })();

    const [, upRes] = await Promise.all([downstreamTask, upstreamTask]);
    clearTimeout(timer);

    if (!upRes.ok) {
      opts.onError?.(upRes.reason);
      clientWs.sendBinary(encodeRfbSecurityFailure(upRes.reason));
      clientWs.detach();
      upstreamWs.detach();
      opts.clientSocket.end();
      opts.upstreamSocket.destroy();
      return false;
    }

    clientWs.sendBinary(Buffer.from([0, 0, 0, 0]));
    const clientTail = clientWs.detach();
    const upstreamTail = upstreamWs.detach();

    if (clientTail.extraPayload.length > 0 && !opts.upstreamSocket.destroyed) {
      opts.upstreamSocket.write(encodeWsFrame(0x2, clientTail.extraPayload, true));
    }
    if (clientTail.extraRaw.length > 0 && !opts.upstreamSocket.destroyed) {
      opts.upstreamSocket.write(clientTail.extraRaw);
    }
    if (upstreamTail.extraPayload.length > 0 && !opts.clientSocket.destroyed) {
      opts.clientSocket.write(encodeWsFrame(0x2, upstreamTail.extraPayload, false));
    }
    if (upstreamTail.extraRaw.length > 0 && !opts.clientSocket.destroyed) {
      opts.clientSocket.write(upstreamTail.extraRaw);
    }

    opts.upstreamSocket.pipe(opts.clientSocket);
    opts.clientSocket.pipe(opts.upstreamSocket);
    return true;
  } catch (err) {
    clearTimeout(timer);
    const msg = timedOut ? 'RFB auto-auth handshake timed out' : err instanceof Error ? err.message : String(err);
    opts.onError?.(msg);
    clientWs.detach();
    upstreamWs.detach();
    opts.clientSocket.destroy();
    opts.upstreamSocket.destroy();
    return false;
  }
}
