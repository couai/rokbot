// Minimal zero-dependency RFC 6455 loopback CDP WebSocket client (Node 18+).
import { randomBytes } from "node:crypto";
import http from "node:http";
import net from "node:net";

/**
 * Fetch JSON from Chromium's local CDP HTTP endpoint (e.g. /json/version or /json/list).
 */
export function cdpHttpJson(port, reqPath, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: Number(port),
        path: reqPath,
        method: "GET",
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if ((res.statusCode || 500) >= 400) {
            reject(new Error(`CDP HTTP ${res.statusCode}: ${text.slice(0, 200)}`));
            return;
          }
          try {
            resolve(text.trim() ? JSON.parse(text) : {});
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`CDP HTTP timeout: ${reqPath}`));
    });
    req.on("error", reject);
    req.end();
  });
}

function encodeClientFrame(payloadBuf, opcode = 0x01) {
  const mask = randomBytes(4);
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) {
    masked[i] = payloadBuf[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, masked]);
}

const MAX_CDP_PAYLOAD_BYTES = 64 * 1024 * 1024;
const MAX_CDP_BUF_BYTES = 128 * 1024 * 1024;

export class CdpClient {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    this.fragOpcode = 0;
    this.fragChunks = [];
    this.fragBytes = 0;

    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("close", () => this._failAll(new Error("CDP WebSocket closed")));
    socket.on("error", (err) => this._failAll(err));
  }

  static connect(wsUrl, timeoutMs = 5000) {
    const parsed = new URL(wsUrl);
    const host = parsed.hostname || "127.0.0.1";
    const port = Number(parsed.port || (parsed.protocol === "wss:" ? 443 : 80));
    const reqPath = `${parsed.pathname || "/"}${parsed.search || ""}`;
    const key = randomBytes(16).toString("base64");

    return new Promise((resolve, reject) => {
      let settled = false;
      const socket = net.createConnection({ host, port });
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          socket.destroy();
          reject(new Error(`CDP WebSocket connect timeout: ${wsUrl}`));
        }
      }, timeoutMs);

      let handshakeBuf = Buffer.alloc(0);
      const onError = (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          socket.destroy();
          reject(err);
        }
      };

      const onData = (chunk) => {
        handshakeBuf = Buffer.concat([handshakeBuf, chunk]);
        const sepIdx = handshakeBuf.indexOf("\r\n\r\n");
        if (sepIdx === -1) return;
        const header = handshakeBuf.subarray(0, sepIdx).toString("latin1");
        const rest = handshakeBuf.subarray(sepIdx + 4);
        socket.removeListener("data", onData);
        socket.removeListener("error", onError);
        clearTimeout(timer);
        if (!/HTTP\/1\.1\s+101\b/.test(header)) {
          settled = true;
          socket.destroy();
          reject(new Error(`CDP WS handshake rejected: ${header.split("\r\n")[0]}`));
          return;
        }
        settled = true;
        const client = new CdpClient(socket);
        if (rest.length > 0) client._onData(rest);
        resolve(client);
      };

      socket.on("error", onError);
      socket.on("data", onData);
      socket.on("connect", () => {
        const req = [
          `GET ${reqPath} HTTP/1.1`,
          `Host: ${host}:${port}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${key}`,
          "Sec-WebSocket-Version: 13",
          "",
          "",
        ].join("\r\n");
        socket.write(req);
      });
    });
  }

  _failAll(err) {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  _onData(chunk) {
    if (this.closed) return;
    if (this.buf.length + chunk.length > MAX_CDP_BUF_BYTES) {
      this._failAll(new Error("CDP frame buffer exceeds 128 MiB limit"));
      this.close();
      return;
    }
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const bigLen = this.buf.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_CDP_PAYLOAD_BYTES)) {
          this._failAll(new Error("CDP frame exceeds 64 MiB limit"));
          this.close();
          return;
        }
        len = Number(bigLen);
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buf.length < offset + maskLen + len) return;

      let payload = this.buf.subarray(offset + maskLen, offset + maskLen + len);
      if (masked) {
        const mask = this.buf.subarray(offset, offset + 4);
        const unmasked = Buffer.alloc(len);
        for (let i = 0; i < len; i += 1) {
          unmasked[i] = payload[i] ^ mask[i & 3];
        }
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }
      this.buf = this.buf.subarray(offset + maskLen + len);

      if (opcode === 0x09) {
        // ping -> pong
        if (!this.closed) {
          try {
            this.socket.write(encodeClientFrame(payload, 0x0a));
          } catch (_) {}
        }
        continue;
      }
      if (opcode === 0x0a) continue; // pong
      if (opcode === 0x08) {
        this._failAll(new Error("CDP WebSocket closed by peer"));
        this.close();
        return;
      }

      if (opcode === 0x00) {
        if (this.fragBytes + payload.length > MAX_CDP_PAYLOAD_BYTES) {
          this.fragChunks = [];
          this.fragBytes = 0;
          this.fragOpcode = 0;
          this._failAll(new Error("CDP fragmented message exceeds 64 MiB limit"));
          this.close();
          return;
        }
        this.fragChunks.push(payload);
        this.fragBytes += payload.length;
        if (fin) {
          const full = Buffer.concat(this.fragChunks);
          this.fragChunks = [];
          this.fragBytes = 0;
          this.fragOpcode = 0;
          this._handleMessage(full);
        }
      } else if (!fin) {
        this.fragOpcode = opcode;
        this.fragChunks = [payload];
        this.fragBytes = payload.length;
      } else {
        this.fragOpcode = 0;
        this.fragChunks = [];
        this.fragBytes = 0;
        this._handleMessage(payload);
      }
    }
    if (this.buf.length > MAX_CDP_PAYLOAD_BYTES + 14) {
      this._failAll(new Error("CDP frame buffer exceeds 64 MiB limit"));
      this.close();
    }
  }

  _handleMessage(payload) {
    let msg;
    try {
      msg = JSON.parse(payload.toString("utf8"));
    } catch (_) {
      return;
    }
    if (typeof msg.id === "number" && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      } else {
        entry.resolve(msg.result || {});
      }
    }
  }

  call(method, params = undefined, timeoutMs = 8000) {
    if (this.closed) {
      return Promise.reject(new Error("CDP client already closed"));
    }
    const id = this.nextId;
    this.nextId += 1;
    const body = params !== undefined ? { id, method, params } : { id, method };
    const buf = Buffer.from(JSON.stringify(body), "utf8");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP call timeout: ${method}`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket.write(encodeClientFrame(buf, 0x01));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  close() {
    if (!this.closed) {
      try {
        this.socket.write(encodeClientFrame(Buffer.alloc(0), 0x08));
      } catch (_) {}
      this.closed = true;
    }
    this.buf = Buffer.alloc(0);
    this.fragChunks = [];
    this.fragBytes = 0;
    this.fragOpcode = 0;
    try {
      this.socket.destroy();
    } catch (_) {}
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("CDP client closed"));
    }
    this.pending.clear();
  }
}
