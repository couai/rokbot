import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function startTempHost(): Promise<{ server: HostServer; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-shutdown-test-'));
  const server = new HostServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    boxMode: 'none',
    forceDemoLlm: true,
  });
  await server.start(true);
  cleanups.push(async () => {
    try {
      await server.stop();
    } catch {
      // ignore if already stopped
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { server, dir };
}

describe('HostServer.stop() graceful shutdown with open connections', () => {
  it('resolves promptly when reverse-proxy / client HTTP keep-alive sockets remain open', async () => {
    const { server } = await startTempHost();
    const agent = new http.Agent({ keepAlive: true, keepAliveMsecs: 60_000 });
    cleanups.push(async () => {
      agent.destroy();
    });

    const statusCode = await new Promise<number>((resolve, reject) => {
      const req = http.get(`${server.url}/healthz`, { agent }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
    });
    expect(statusCode).toBe(200);

    // Keep-alive socket stays parked in the agent pool; stop() must still resolve quickly.
    const started = Date.now();
    await server.stop();
    const elapsedMs = Date.now() - started;
    expect(elapsedMs).toBeLessThan(2_000);

    // Verify port was actually released and can be rebound immediately.
    const rebound = await new Promise<boolean>((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen(server.port, '127.0.0.1', () => {
        probe.close(() => resolve(true));
      });
    });
    expect(rebound).toBe(true);
  });

  it('forcibly tears down stalled active HTTP sockets so seamless restart never deadlocks', async () => {
    const { server } = await startTempHost();

    // Open a raw socket with an incomplete HTTP request (non-idle active connection).
    const socket = net.connect({ host: '127.0.0.1', port: server.port });
    cleanups.push(async () => {
      socket.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => {
        socket.write('POST /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 1000\r\n\r\npartial');
        resolve();
      });
      socket.once('error', reject);
    });
    // Suppress expected ECONNRESET when server tears down the stalled socket.
    socket.on('error', () => {});

    // Give the server a tick to register the active request.
    await new Promise((r) => setTimeout(r, 50));

    const started = Date.now();
    await server.stop();
    const elapsedMs = Date.now() - started;
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it('is idempotent when called after the HTTP server has already stopped', async () => {
    const { server } = await startTempHost();
    await server.stop();
    await expect(server.stop()).resolves.toBeUndefined();
  });
});
