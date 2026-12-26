import crypto from 'node:crypto';
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { VoiceWsProxy } from '../src/main/voice-ws-proxy.js';

function makeAcceptKey(key: string): string {
  return crypto
    .createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0C85B11B`)
    .digest('base64');
}

function performRawWsHandshake(
  wsUrl: string,
  headers: Record<string, string> = {},
): Promise<{ statusLine: string; headers: Record<string, string>; socket: import('node:net').Socket; rest: Buffer }> {
  const u = new URL(wsUrl);
  const key = crypto.randomBytes(16).toString('base64');
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: u.hostname,
      port: Number(u.port),
      path: `${u.pathname}${u.search}`,
      method: 'GET',
      headers: {
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
        ...headers,
      },
    });
    req.once('upgrade', (res, socket, head) => {
      const normalized: Record<string, string> = {};
      for (const [k, v] of Object.entries(res.headers)) {
        if (typeof v === 'string') normalized[k.toLowerCase()] = v;
      }
      resolve({
        statusLine: `HTTP/1.1 ${res.statusCode} ${res.statusMessage}`,
        headers: normalized,
        socket: socket as import('node:net').Socket,
        rest: head,
      });
    });
    req.once('response', (res) => {
      res.resume();
      reject(new Error(`Unexpected HTTP ${res.statusCode} ${res.statusMessage}`));
    });
    req.once('error', reject);
    req.end();
  });
}

describe('VoiceWsProxy loopback relay', () => {
  const proxies: VoiceWsProxy[] = [];
  const servers: http.Server[] = [];

  afterEach(async () => {
    for (const p of proxies.splice(0)) p.close();
    for (const s of servers.splice(0)) {
      s.closeAllConnections?.();
      await new Promise<void>((r) => s.close(() => r()));
    }
  });

  it('rewrites Origin to upstream origin, falls back from failing primary to healthy fallback, and relays data', async () => {
    // Failing primary server (simulates broken Tailcat tunnel returning 502)
    const failingSrv = http.createServer();
    failingSrv.on('upgrade', (_req, socket) => {
      socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      socket.destroy();
    });
    await new Promise<void>((r) => failingSrv.listen(0, '127.0.0.1', () => r()));
    servers.push(failingSrv);
    const failPort = (failingSrv.address() as { port: number }).port;

    // Healthy fallback server requiring Origin to equal its own http origin
    let receivedOrigin: string | undefined;
    let receivedProto: string | undefined;
    let healthySocket: import('node:stream').Duplex | null = null;
    const healthySrv = http.createServer();
    healthySrv.on('upgrade', (req, socket) => {
      healthySocket = socket;
      receivedOrigin = req.headers.origin;
      receivedProto = req.headers['sec-websocket-protocol'];
      const expectedOrigin = `http://127.0.0.1:${(healthySrv.address() as { port: number }).port}`;
      if (receivedOrigin !== expectedOrigin) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const key = String(req.headers['sec-websocket-key'] ?? '');
      socket.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${makeAcceptKey(key)}`,
          ...(receivedProto ? [`Sec-WebSocket-Protocol: ${receivedProto}`] : []),
          '',
          '',
        ].join('\r\n'),
      );
      socket.on('data', (chunk) => socket.write(chunk));
    });
    await new Promise<void>((r) => healthySrv.listen(0, '127.0.0.1', () => r()));
    servers.push(healthySrv);
    const okPort = (healthySrv.address() as { port: number }).port;

    const proxy = new VoiceWsProxy();
    proxies.push(proxy);
    const localWsUrl = await proxy.registerTarget({
      primaryUrl: `ws://127.0.0.1:${failPort}/local/voice/realtime`,
      fallbackUrl: `ws://127.0.0.1:${okPort}/local/voice/realtime`,
    });
    expect(localWsUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/voice-proxy\/[a-f0-9]{48}$/);

    const conn = await performRawWsHandshake(localWsUrl, {
      Origin: 'rokbot-app://app',
      'Sec-WebSocket-Protocol': 'xai-client-secret.test123',
    });
    expect(conn.statusLine).toContain('101');
    expect(receivedOrigin).toBe(`http://127.0.0.1:${okPort}`);
    expect(receivedProto).toBe('xai-client-secret.test123');

    const echoed = await new Promise<string>((resolve) => {
      conn.socket.once('data', (chunk) => resolve(chunk.toString('utf8')));
      conn.socket.write('ping-voice');
    });
    expect(echoed).toBe('ping-voice');
    conn.socket.destroy();
    (healthySocket as import('node:stream').Duplex | null)?.destroy();

    // One-time ticket must not be reusable
    await expect(performRawWsHandshake(localWsUrl)).rejects.toThrow(/401/);
  });
});
