import crypto from 'node:crypto';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HostDatabase } from '../src/storage/db.js';
import { BoxManager } from '../src/box/client.js';
import {
  bridgeWebSocketRfbAuth,
  encryptArdCredentials,
  encryptVncDesChallenge,
} from '../src/server/rfb-ws-auth.js';
import { injectVncEmbedBridge } from '../src/server/vnc.js';

function wsFrame(payload: Buffer, masked = false): Buffer {
  const len = payload.length;
  const headerLen = len < 126 ? 2 : 4;
  const maskLen = masked ? 4 : 0;
  const out = Buffer.alloc(headerLen + maskLen + len);
  out[0] = 0x82;
  if (len < 126) {
    out[1] = (masked ? 0x80 : 0) | len;
  } else {
    out[1] = (masked ? 0x80 : 0) | 126;
    out.writeUInt16BE(len, 2);
  }
  let off = headerLen;
  if (masked) {
    const mask = crypto.randomBytes(4);
    mask.copy(out, off);
    off += 4;
    for (let i = 0; i < len; i++) out[off + i] = payload[i]! ^ mask[i & 3]!;
  } else {
    payload.copy(out, off);
  }
  return out;
}

class WsTestReader {
  private raw = Buffer.alloc(0);
  private payload = Buffer.alloc(0);
  private waiters: Array<{ n: number; resolve: (b: Buffer) => void; reject: (e: Error) => void }> = [];

  constructor(private readonly socket: net.Socket) {
    socket.on('data', (chunk) => {
      this.raw = Buffer.concat([this.raw, chunk]);
      while (this.raw.length >= 2) {
        const masked = (this.raw[1]! & 0x80) !== 0;
        let len = this.raw[1]! & 0x7f;
        let hdr = 2;
        if (len === 126) {
          if (this.raw.length < 4) break;
          len = this.raw.readUInt16BE(2);
          hdr = 4;
        }
        const end = hdr + (masked ? 4 : 0) + len;
        if (this.raw.length < end) break;
        const p = Buffer.alloc(len);
        if (masked) {
          const m = this.raw.subarray(hdr, hdr + 4);
          for (let i = 0; i < len; i++) p[i] = this.raw[hdr + 4 + i]! ^ m[i & 3]!;
        } else {
          this.raw.subarray(hdr, end).copy(p);
        }
        this.raw = this.raw.subarray(end);
        this.payload = Buffer.concat([this.payload, p]);
      }
      while (this.waiters.length > 0 && this.payload.length >= this.waiters[0]!.n) {
        const w = this.waiters.shift()!;
        const out = this.payload.subarray(0, w.n);
        this.payload = this.payload.subarray(w.n);
        w.resolve(out);
      }
    });
    socket.on('close', () => {
      for (const w of this.waiters.splice(0)) w.reject(new Error('closed'));
    });
  }

  read(n: number): Promise<Buffer> {
    if (this.payload.length >= n) {
      const out = this.payload.subarray(0, n);
      this.payload = this.payload.subarray(n);
      return Promise.resolve(out);
    }
    return new Promise((resolve, reject) => this.waiters.push({ n, resolve, reject }));
  }

  send(buf: Buffer, masked: boolean): void {
    this.socket.write(wsFrame(buf, masked));
  }
}

function makeSocketPair(): Promise<{ a: net.Socket; b: net.Socket; close: () => void }> {
  return new Promise((resolve) => {
    let a: net.Socket | null = null;
    const srv = net.createServer((sock) => {
      a = sock;
      srv.close();
      if (b) resolve({ a, b, close: () => { a!.destroy(); b.destroy(); } });
    });
    let b: net.Socket;
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as net.AddressInfo;
      b = net.createConnection(addr.port, '127.0.0.1', () => {
        if (a) resolve({ a, b, close: () => { a!.destroy(); b.destroy(); } });
      });
    });
  });
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let r = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % mod;
    e >>= 1n;
    b = (b * b) % mod;
  }
  return r;
}

describe('RFB WebSocket server-side auto-auth', () => {
  it('computes RFC 6143 VncAuth DES response deterministically', () => {
    // Classic VNC DES vector (RFC 6143 / RealVNC): password "password", zero challenge
    const out1 = encryptVncDesChallenge(Buffer.alloc(16, 0), 'password');
    const out2 = encryptVncDesChallenge(Buffer.alloc(16, 0), 'password');
    expect(out1.length).toBe(16);
    expect(out1.equals(out2)).toBe(true);
    // Two identical 8-byte blocks under ECB produce identical 8-byte ciphertext blocks.
    expect(out1.subarray(0, 8).equals(out1.subarray(8, 16))).toBe(true);
    // Different passwords produce different responses.
    expect(encryptVncDesChallenge(Buffer.alloc(16, 0), 'secret').equals(out1)).toBe(false);
    // Passwords beyond 8 bytes are truncated per RFC 6143.
    expect(
      encryptVncDesChallenge(Buffer.alloc(16, 0xaa), '12345678extra').equals(
        encryptVncDesChallenge(Buffer.alloc(16, 0xaa), '12345678'),
      ),
    ).toBe(true);
  });

  it('authenticates Apple ARD (type 30) and bridges ServerInit transparently', async () => {
    const clientPair = await makeSocketPair();
    const upstreamPair = await makeSocketPair();
    const browser = new WsTestReader(clientPair.b);
    const mockVnc = new WsTestReader(upstreamPair.b);

    // Small 128-bit safe prime just for fast unit test verification
    const p = 0xffffffffffffffc5ffffffffffffffn;
    const g = 2n;
    const srvPriv = 0x123456789abcdef123456789abcdefn;
    const keyLen = 16;
    const primeBuf = Buffer.from(p.toString(16).padStart(keyLen * 2, '0'), 'hex');
    const srvPubBuf = Buffer.from(modPow(g, srvPriv, p).toString(16).padStart(keyLen * 2, '0'), 'hex');

    const bridgePromise = bridgeWebSocketRfbAuth({
      clientSocket: clientPair.a,
      clientHead: Buffer.alloc(0),
      upstreamSocket: upstreamPair.a,
      upstreamHead: Buffer.alloc(0),
      username: 'macuser',
      password: 'demo-password',
    });

    const upstreamTask = (async () => {
      mockVnc.send(Buffer.from('RFB 003.889\n'), false);
      expect((await mockVnc.read(12)).toString('ascii')).toBe('RFB 003.008\n');
      mockVnc.send(Buffer.from([2, 30, 2]), false);
      expect((await mockVnc.read(1))[0]).toBe(30);
      const genBuf = Buffer.alloc(2);
      genBuf.writeUInt16BE(Number(g), 0);
      const lenBuf = Buffer.alloc(2);
      lenBuf.writeUInt16BE(keyLen, 0);
      mockVnc.send(Buffer.concat([genBuf, lenBuf, primeBuf, srvPubBuf]), false);
      const authPayload = await mockVnc.read(128 + keyLen);
      const enc = authPayload.subarray(0, 128);
      const clientPub = BigInt(`0x${authPayload.subarray(128).toString('hex')}`);
      const shared = Buffer.from(modPow(clientPub, srvPriv, p).toString(16).padStart(keyLen * 2, '0'), 'hex');
      const aesKey = crypto.createHash('md5').update(shared).digest();
      const decipher = crypto.createDecipheriv('aes-128-ecb', aesKey, null);
      decipher.setAutoPadding(false);
      const creds = Buffer.concat([decipher.update(enc), decipher.final()]);
      const user = creds.subarray(0, creds.indexOf(0)).toString('utf8');
      const passStart = 64;
      const passEnd = creds.indexOf(0, passStart);
      const pass = creds.subarray(passStart, passEnd).toString('utf8');
      expect(user).toBe('macuser');
      expect(pass).toBe('demo-password');
      mockVnc.send(Buffer.from([0, 0, 0, 0]), false);
      // Verify post-auth ClientInit -> ServerInit passes through untouched
      expect((await mockVnc.read(1))[0]).toBe(1);
      mockVnc.send(Buffer.from('OK_INIT'), false);
    })();

    const browserTask = (async () => {
      expect((await browser.read(12)).toString('ascii')).toBe('RFB 003.008\n');
      browser.send(Buffer.from('RFB 003.008\n'), true);
      expect([...(await browser.read(2))]).toEqual([1, 1]);
      browser.send(Buffer.from([1]), true);
      expect([...(await browser.read(4))]).toEqual([0, 0, 0, 0]);
      browser.send(Buffer.from([1]), true);
      expect((await browser.read(7)).toString('ascii')).toBe('OK_INIT');
    })();

    const [ok] = await Promise.all([bridgePromise, upstreamTask, browserTask]);
    expect(ok).toBe(true);
    clientPair.close();
    upstreamPair.close();
  });

  it('authenticates VncAuth (type 2) and fails safely on bad password without leaking secret', async () => {
    const clientPair = await makeSocketPair();
    const upstreamPair = await makeSocketPair();
    const browser = new WsTestReader(clientPair.b);
    const mockVnc = new WsTestReader(upstreamPair.b);
    const challenge = crypto.randomBytes(16);
    const expected = encryptVncDesChallenge(challenge, 'vnc-pass');
    const seenErrors: string[] = [];

    const bridgePromise = bridgeWebSocketRfbAuth({
      clientSocket: clientPair.a,
      clientHead: Buffer.alloc(0),
      upstreamSocket: upstreamPair.a,
      upstreamHead: Buffer.alloc(0),
      password: 'wrong-secret-value',
      onError: (m) => seenErrors.push(m),
    });

    const upstreamTask = (async () => {
      mockVnc.send(Buffer.from('RFB 003.008\n'), false);
      await mockVnc.read(12);
      mockVnc.send(Buffer.from([1, 2]), false);
      expect((await mockVnc.read(1))[0]).toBe(2);
      mockVnc.send(challenge, false);
      const got = await mockVnc.read(16);
      expect(got.equals(expected)).toBe(false);
      const reason = Buffer.from('Authentication failure', 'utf8');
      const fail = Buffer.alloc(8 + reason.length);
      fail.writeUInt32BE(1, 0);
      fail.writeUInt32BE(reason.length, 4);
      reason.copy(fail, 8);
      mockVnc.send(fail, false);
    })();

    const browserTask = (async () => {
      await browser.read(12);
      browser.send(Buffer.from('RFB 003.008\n'), true);
      expect([...(await browser.read(2))]).toEqual([1, 1]);
      browser.send(Buffer.from([1]), true);
      const resCode = (await browser.read(4)).readUInt32BE(0);
      expect(resCode).toBe(1);
      const rLen = (await browser.read(4)).readUInt32BE(0);
      const rText = (await browser.read(rLen)).toString('utf8');
      expect(rText).toBe('Authentication failure');
      expect(rText).not.toContain('wrong-secret-value');
    })();

    const [ok] = await Promise.all([bridgePromise, upstreamTask, browserTask]);
    expect(ok).toBe(false);
    expect(seenErrors.join(' ')).not.toContain('wrong-secret-value');
    clientPair.close();
    upstreamPair.close();
  });

  it('masks hostVncPassword in BoxManager public config and preserves it on blank update', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-vnc-cfg-'));
    try {
      const db = new HostDatabase(dir);
      const bm = new BoxManager(db, { boxMode: 'host' });
      bm.updateConfig({
        hostVncUrl: 'http://127.0.0.1:6080',
        hostVncUsername: 'macuser',
        hostVncPassword: 'super-secret-value',
      });
      const pub = bm.getPublicConfig() as unknown as Record<string, unknown>;
      expect(pub.hostVncUrl).toBe('http://127.0.0.1:6080');
      expect(pub.hostVncUsername).toBe('macuser');
      expect(pub.hasHostVncPassword).toBe(true);
      expect(pub.hostVncPassword).toBeUndefined();

      bm.updateConfig({ hostVncPassword: '••••••••' });
      expect(bm.getConfig().hostVncPassword).toBe('super-secret-value');

      bm.updateConfig({ hostVncPassword: '' });
      expect(bm.getConfig().hostVncPassword).toBe('super-secret-value');

      bm.updateConfig({ clearHostVncPassword: true });
      expect(bm.getConfig().hostVncPassword).toBe('');
      expect(bm.getPublicConfig().hasHostVncPassword).toBe(false);
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('injectVncEmbedBridge keeps noVNC credentials dialogs clickable and reports credentials phase', () => {
    const html = injectVncEmbedBridge('<!doctype html><html><head></head><body></body></html>');
    expect(html).toContain('#noVNC_credentials_dlg.noVNC_open');
    expect(html).toContain('#noVNC_password_dlg.noVNC_open');
    expect(html).toContain('credentialsRequired: true');
    expect(html).toContain('isCredentialsOpen()');
  });

  it('injectVncEmbedBridge falls back to default cursor when remote cursor is none or transparent', () => {
    const html = injectVncEmbedBridge('<!doctype html><html><head></head><body></body></html>');
    expect(html).toContain('function ensureVisibleCanvasCursor(canvas)');
    expect(html).toContain('cursorStyleObserver');
    expect(html).toContain("attributeFilter: ['style']");
    expect(html).toContain("canvas.style.cursor = 'default'");
    const scriptMatch = html.match(/<script id="rokbot-vnc-embed-bridge">([\s\S]*?)<\/script>/);
    expect(scriptMatch).not.toBeNull();
    expect(() => new Function(scriptMatch![1]!)).not.toThrow();
  });

  it('encryptArdCredentials rejects mismatched prime lengths cleanly', () => {
    expect(() =>
      encryptArdCredentials({
        generator: Buffer.from([0, 2]),
        keyLength: 16,
        prime: Buffer.alloc(8, 1),
        serverPublicKey: Buffer.alloc(16, 1),
        username: 'u',
        password: 'p',
      }),
    ).toThrow(/key length/i);
  });
});
