import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createLocalExecBridge } from '../runtime/local-exec-bridge.mjs';
import { DeviceConnections } from '../server/proxy.mjs';
import { LocalExecProxy } from '../server/local-exec-proxy.mjs';

function startMockUpstream(bridge, expectedToken = 'internal-secret') {
  const activeSseResponses = new Set();
  let lastLargeBodyBytes = 0;

  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.writeHead(401);
      res.end('unauthorized');
      return;
    }
    if (req.method === 'GET' && req.url === '/local-exec/requests') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
      });
      activeSseResponses.add(res);
      const detach = bridge.registerProvider((frame) => {
        if (!res.destroyed && !res.writableEnded) {
          res.write(`data: ${JSON.stringify(frame)}\n\n`);
        }
      });
      const cleanup = () => {
        activeSseResponses.delete(res);
        detach();
      };
      req.once('close', cleanup);
      res.once('close', cleanup);
      return;
    }
    if (req.method === 'POST' && req.url === '/local-exec/responses') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      lastLargeBodyBytes = raw.length;
      const body = JSON.parse(raw.toString('utf8'));
      bridge.submitResponses(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: new URL(`http://127.0.0.1:${addr.port}`),
        getLastBodyBytes: () => lastLargeBodyBytes,
        close: () => new Promise((done) => {
          for (const res of activeSseResponses) {
            try { res.destroy(); } catch {}
          }
          server.closeAllConnections?.();
          server.close(() => done());
        }),
      });
    });
  });
}

function startProxyServer(proxy) {
  const server = http.createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://127.0.0.1').pathname;
      if (await proxy.route(req, res, path)) return;
      res.writeHead(404);
      res.end();
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(error?.status ?? 500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: error?.message ?? 'error' }));
      }
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((done) => {
          server.closeAllConnections?.();
          server.close(() => done());
        }),
      });
    });
  });
}

async function openSseUntilWelcome(url, token) {
  const controller = new AbortController();
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
    signal: controller.signal,
  });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let welcome = null;
  while (!welcome) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
      if (data) {
        const parsed = JSON.parse(data);
        if (parsed.kind === 'welcome') {
          welcome = parsed;
          break;
        }
      }
    }
  }
  return {
    welcome,
    close: async () => {
      controller.abort();
      try { await reader.cancel(); } catch {}
    },
    readNextDone: async () => {
      try {
        while (true) {
          const { done } = await reader.read();
          if (done) return true;
        }
      } catch {
        return true;
      }
    },
  };
}

test('LocalExecProxy injects exact welcome.providerId for concurrent devices sending hello in reverse order', async (t) => {
  const bridge = createLocalExecBridge();
  const upstream = await startMockUpstream(bridge);
  const connections = new DeviceConnections();
  const proxy = new LocalExecProxy({
    authenticate: (req) => {
      const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
      return { id: token, platform: 'desktop' };
    },
    connections,
    hostUrl: upstream.url,
    internalToken: 'internal-secret',
  });
  const gateway = await startProxyServer(proxy);

  t.after(async () => {
    proxy.close();
    connections.close();
    await gateway.close();
    await upstream.close();
  });

  const miniSse = await openSseUntilWelcome(`${gateway.baseUrl}/local-exec/requests`, 'device-mini');
  const mbpSse = await openSseUntilWelcome(`${gateway.baseUrl}/local-exec/requests`, 'device-mbp');

  assert.ok(miniSse.welcome?.providerId);
  assert.ok(mbpSse.welcome?.providerId);
  assert.notEqual(miniSse.welcome.providerId, mbpSse.welcome.providerId);

  // Post hello WITHOUT providerId in reverse order (mbp first, then mini).
  const resMbp = await fetch(`${gateway.baseUrl}/local-exec/responses`, {
    method: 'POST',
    headers: { authorization: 'Bearer device-mbp', 'content-type': 'application/json' },
    body: JSON.stringify({
      frames: [{ kind: 'hello', computerId: 'mac-mbp', label: 'hongfaqiudeMacBook-Pro.local' }],
    }),
  });
  assert.equal(resMbp.status, 200);

  const resMini = await fetch(`${gateway.baseUrl}/local-exec/responses`, {
    method: 'POST',
    headers: { authorization: 'Bearer device-mini', 'content-type': 'application/json' },
    body: JSON.stringify({
      frames: [{ kind: 'hello', computerId: 'mac-mini', label: 'liangqishideMac-mini.local' }],
    }),
  });
  assert.equal(resMini.status, 200);

  const computers = bridge.listComputers();
  assert.equal(computers.length, 2);
  const byId = new Map(computers.map((c) => [c.id, c]));
  assert.equal(byId.get('mac-mini')?.label, 'liangqishideMac-mini.local');
  assert.equal(byId.get('mac-mbp')?.label, 'hongfaqiudeMacBook-Pro.local');
  assert.equal(bridge.resolveProvider('mac-mini')?.id, miniSse.welcome.providerId);
  assert.equal(bridge.resolveProvider('mac-mbp')?.id, mbpSse.welcome.providerId);

  await miniSse.close();
  await mbpSse.close();
});

test('LocalExecProxy tears down previous SSE stream when the same desktop device reconnects', async (t) => {
  const bridge = createLocalExecBridge();
  const upstream = await startMockUpstream(bridge);
  const connections = new DeviceConnections();
  const proxy = new LocalExecProxy({
    authenticate: () => ({ id: 'device-mini', platform: 'desktop' }),
    connections,
    hostUrl: upstream.url,
    internalToken: 'internal-secret',
  });
  const gateway = await startProxyServer(proxy);

  t.after(async () => {
    proxy.close();
    connections.close();
    await gateway.close();
    await upstream.close();
  });

  const firstSse = await openSseUntilWelcome(`${gateway.baseUrl}/local-exec/requests`, 'device-mini');
  const firstEnded = firstSse.readNextDone();
  await fetch(`${gateway.baseUrl}/local-exec/responses`, {
    method: 'POST',
    headers: { authorization: 'Bearer device-mini', 'content-type': 'application/json' },
    body: JSON.stringify({
      frames: [{ kind: 'hello', computerId: 'mac-mini', label: 'Mac mini' }],
    }),
  });
  assert.equal(bridge.providers.size, 1);

  const secondSse = await openSseUntilWelcome(`${gateway.baseUrl}/local-exec/requests`, 'device-mini');
  assert.equal(await firstEnded, true, 'previous SSE stream must close immediately on reconnect');

  await fetch(`${gateway.baseUrl}/local-exec/responses`, {
    method: 'POST',
    headers: { authorization: 'Bearer device-mini', 'content-type': 'application/json' },
    body: JSON.stringify({
      frames: [{ kind: 'hello', computerId: 'mac-mini', label: 'Mac mini' }],
    }),
  });

  // Give upstream close event a tick to detach the superseded provider.
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(bridge.providers.size, 1);
  assert.equal(bridge.listComputers().length, 1);
  assert.equal(bridge.resolveProvider('mac-mini')?.id, secondSse.welcome.providerId);

  await firstSse.close();
  await secondSse.close();
});

test('LocalExecProxy streams >64KB POST /local-exec/responses payloads without truncation', async (t) => {
  const bridge = createLocalExecBridge();
  const upstream = await startMockUpstream(bridge);
  const connections = new DeviceConnections();
  const proxy = new LocalExecProxy({
    authenticate: () => ({ id: 'device-mini', platform: 'desktop' }),
    connections,
    hostUrl: upstream.url,
    internalToken: 'internal-secret',
  });
  const gateway = await startProxyServer(proxy);

  t.after(async () => {
    proxy.close();
    connections.close();
    await gateway.close();
    await upstream.close();
  });

  const sse = await openSseUntilWelcome(`${gateway.baseUrl}/local-exec/requests`, 'device-mini');
  await fetch(`${gateway.baseUrl}/local-exec/responses`, {
    method: 'POST',
    headers: { authorization: 'Bearer device-mini', 'content-type': 'application/json' },
    body: JSON.stringify({
      frames: [{ kind: 'hello', computerId: 'mac-mini', label: 'Mac mini' }],
    }),
  });

  const largePayload = JSON.stringify({
    providerId: sse.welcome.providerId,
    frames: [{ kind: 'file', requestId: 'req-1', bytesBase64: 'A'.repeat(128 * 1024) }],
  });
  // Send as a stream (without explicit Content-Length or chunked) to exercise the >64KB PassThrough overflow branch as well.
  const streamBody = new ReadableStream({
    start(controller) {
      const bytes = Buffer.from(largePayload, 'utf8');
      for (let off = 0; off < bytes.length; off += 16 * 1024) {
        controller.enqueue(bytes.subarray(off, Math.min(bytes.length, off + 16 * 1024)));
      }
      controller.close();
    },
  });
  const postRes = await fetch(`${gateway.baseUrl}/local-exec/responses`, {
    method: 'POST',
    headers: { authorization: 'Bearer device-mini', 'content-type': 'application/json' },
    body: streamBody,
    duplex: 'half',
  });
  assert.equal(postRes.status, 200);
  assert.equal(upstream.getLastBodyBytes(), Buffer.byteLength(largePayload));

  await sse.close();
});
