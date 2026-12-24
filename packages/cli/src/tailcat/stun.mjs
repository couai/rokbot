import crypto from 'node:crypto';
import dgram from 'node:dgram';

const DEFAULT_STUN_SERVERS = [
  { host: 'stun.l.google.com', port: 19302 },
  { host: 'stun.cloudflare.com', port: 3478 },
  { host: 'stun1.l.google.com', port: 19302 },
];

const STUN_MAGIC_COOKIE = 0x2112a442;

function buildBindingRequest() {
  const buf = Buffer.alloc(20);
  buf.writeUInt16BE(0x0001, 0); // Binding Request
  buf.writeUInt16BE(0x0000, 2); // Message Length
  buf.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  const txId = crypto.randomBytes(12);
  txId.copy(buf, 8);
  return { buf, txId };
}

function parseMappedAddress(msg, expectedTxId) {
  if (msg.length < 20) return null;
  if (msg.readUInt16BE(0) !== 0x0101) return null; // Binding Success
  if (msg.readUInt32BE(4) !== STUN_MAGIC_COOKIE) return null;
  if (!msg.subarray(8, 20).equals(expectedTxId)) return null;

  const msgLen = msg.readUInt16BE(2);
  let offset = 20;
  const end = Math.min(msg.length, 20 + msgLen);
  while (offset + 4 <= end) {
    const type = msg.readUInt16BE(offset);
    const len = msg.readUInt16BE(offset + 2);
    const val = msg.subarray(offset + 4, offset + 4 + len);
    offset += 4 + Math.ceil(len / 4) * 4;
    if ((type === 0x0020 || type === 0x0001) && val.length >= 8 && val[1] === 0x01) {
      const xor = type === 0x0020;
      const rawPort = val.readUInt16BE(2);
      const port = xor ? rawPort ^ (STUN_MAGIC_COOKIE >>> 16) : rawPort;
      const rawIp = val.readUInt32BE(4);
      const ipInt = xor ? (rawIp ^ STUN_MAGIC_COOKIE) >>> 0 : rawIp;
      const ip = [
        (ipInt >>> 24) & 0xff,
        (ipInt >>> 16) & 0xff,
        (ipInt >>> 8) & 0xff,
        ipInt & 0xff,
      ].join('.');
      return `${ip}:${port}`;
    }
  }
  return null;
}

/**
 * Probes multiple STUN servers from a SINGLE local UDP socket to distinguish
 * Endpoint-Independent Mapping (EIM, P2P hole-punch friendly) from Symmetric NAT.
 */
export async function probeStunNat({ servers = DEFAULT_STUN_SERVERS, timeoutMs = 3_500 } = {}) {
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, () => resolve());
  });

  const results = [];
  try {
    for (const srv of servers) {
      const { buf, txId } = buildBindingRequest();
      const mapped = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          socket.off('message', onMsg);
          resolve(null);
        }, timeoutMs);
        const onMsg = (msg) => {
          const addr = parseMappedAddress(msg, txId);
          if (addr) {
            clearTimeout(timer);
            socket.off('message', onMsg);
            resolve(addr);
          }
        };
        socket.on('message', onMsg);
        socket.send(buf, srv.port, srv.host, (err) => {
          if (err) {
            clearTimeout(timer);
            socket.off('message', onMsg);
            resolve(null);
          }
        });
      });
      results.push({ server: `${srv.host}:${srv.port}`, mapped });
    }
  } finally {
    try {
      socket.close();
    } catch {
      // ignore
    }
  }

  const valid = results.map((r) => r.mapped).filter(Boolean);
  const unique = Array.from(new Set(valid));
  let natType = 'unknown';
  let holePunchFriendly = false;
  if (unique.length === 1 && valid.length >= 2) {
    natType = 'EIM (Endpoint-Independent Mapping)';
    holePunchFriendly = true;
  } else if (unique.length > 1) {
    natType = 'Symmetric NAT (ports vary by destination)';
    holePunchFriendly = false;
  } else if (unique.length === 1) {
    natType = 'Single response (inconclusive)';
  }

  return {
    ok: valid.length > 0,
    natType,
    holePunchFriendly,
    uniqueMappings: unique,
    results,
  };
}
