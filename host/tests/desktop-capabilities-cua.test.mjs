import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { DesktopCapabilities } from '../server/desktop-capabilities.mjs';

function startCapabilitiesServer(t, { enabled = () => true } = {}) {
  const internalToken = 'internal-secret-token-0123456789abcdef';
  const capabilities = new DesktopCapabilities({
    authenticate: req => {
      const auth = req.headers.authorization;
      if (auth === 'Bearer dev-linux') return { id: 'dev-linux', platform: 'desktop' };
      if (auth === 'Bearer dev-win') return { id: 'dev-win', platform: 'desktop' };
      if (auth === 'Bearer dev-mac') return { id: 'dev-mac', platform: 'desktop' };
      const err = new Error('Unauthorized');
      err.status = 401;
      throw err;
    },
    internalToken,
    enabled,
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    try {
      const handled = await capabilities.route(req, res, url.pathname);
      if (!handled) {
        res.writeHead(404).end();
      }
    } catch (error) {
      res.writeHead(error.status ?? 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }
  });

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      t.after(() => {
        capabilities.close();
        server.closeAllConnections?.();
        server.close();
      });
      resolve({ base, internalToken, capabilities });
    });
  });
}

async function connectSse(url, headers) {
  const controller = new AbortController();
  const response = await fetch(url, { headers, signal: controller.signal });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const nextFrame = async () => {
    while (true) {
      const idx = buffer.indexOf('\n\n');
      if (idx >= 0) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const dataLine = block.split('\n').find(line => line.startsWith('data: '));
        if (dataLine) return JSON.parse(dataLine.slice(6));
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error('SSE closed');
      buffer += decoder.decode(value, { stream: true });
    }
  };

  return { controller, nextFrame };
}

test('DesktopCapabilities accepts linux platform, >32 cua_* tools, rejects unsafe names, and forwards CUA calls', async t => {
  const { base, internalToken, capabilities } = await startCapabilitiesServer(t);

  const linuxSse = await connectSse(`${base}/desktop-capabilities/requests?platform=linux`, {
    authorization: 'Bearer dev-linux',
  });
  t.after(() => linuxSse.controller.abort());

  const welcome = await linuxSse.nextFrame();
  assert.equal(welcome.kind, 'welcome');
  assert.equal(welcome.machineId, 'linux-dev-linux');

  // Reject unsafe / uppercase tool names
  const badHello = await fetch(`${base}/desktop-capabilities/responses`, {
    method: 'POST',
    headers: { authorization: 'Bearer dev-linux', 'content-type': 'application/json' },
    body: JSON.stringify({
      providerId: welcome.providerId,
      frames: [{
        kind: 'hello',
        label: 'linux-ws',
        tools: [{ name: 'cua_BAD_NAME', description: 'bad', inputSchema: { type: 'object' } }],
      }],
    }),
  });
  assert.equal(badHello.status, 400);

  // Accept 40 valid cua_* tools (above legacy 32 limit)
  const cuaTools = Array.from({ length: 40 }, (_, idx) => ({
    name: idx === 0 ? 'cua_get_window_state' : `cua_action_${idx}`,
    description: `CUA tool ${idx}`,
    inputSchema: { type: 'object', properties: {} },
  }));
  const goodHello = await fetch(`${base}/desktop-capabilities/responses`, {
    method: 'POST',
    headers: { authorization: 'Bearer dev-linux', 'content-type': 'application/json' },
    body: JSON.stringify({
      providerId: welcome.providerId,
      frames: [{ kind: 'hello', label: 'linux-ws', tools: cuaTools }],
    }),
  });
  assert.equal(goodHello.status, 200);

  const listed = capabilities.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].platform, 'linux');
  assert.equal(listed[0].machineId, 'linux-dev-linux');
  assert.equal(listed[0].tools.length, 40);

  // Round-trip /internal/desktop-capabilities/call -> SSE call -> POST result
  const callPromise = fetch(`${base}/internal/desktop-capabilities/call`, {
    method: 'POST',
    headers: { authorization: `Bearer ${internalToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      machineId: 'linux-dev-linux',
      conversationId: 'bot-1',
      toolId: 'cua_get_window_state',
      arguments: { include_screenshot: true },
    }),
  });

  const forwarded = await linuxSse.nextFrame();
  assert.equal(forwarded.kind, 'call');
  assert.equal(forwarded.toolId, 'cua_get_window_state');

  const expectedOutcome = {
    status: 'done',
    outputJson: JSON.stringify({
      isError: false,
      content: [
        { type: 'text', text: '{"window":"Terminal"}' },
        { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      ],
    }),
  };
  const postResult = await fetch(`${base}/desktop-capabilities/responses`, {
    method: 'POST',
    headers: { authorization: 'Bearer dev-linux', 'content-type': 'application/json' },
    body: JSON.stringify({
      providerId: welcome.providerId,
      frames: [{ kind: 'result', requestId: forwarded.requestId, outcome: expectedOutcome }],
    }),
  });
  assert.equal(postResult.status, 200);

  const internalRes = await callPromise;
  assert.equal(internalRes.status, 200);
  assert.deepEqual(await internalRes.json(), expectedOutcome);
});
