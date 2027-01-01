import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { HostAdminClient } from '../src/lib/host-client.mjs';

test('HostAdminClient.getMediaConfig and saveMediaConfig call /admin/api/media-config', async () => {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      requests.push({
        method: req.method,
        url: req.url,
        csrf: req.headers['x-rokbot-csrf'],
        body: body ? JSON.parse(body) : null,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/admin/api/media-config' && req.method === 'GET') {
        res.end(JSON.stringify({ stt: { provider: 'openai' }, tts: { provider: 'edge' } }));
        return;
      }
      if (req.url === '/admin/api/media-config' && req.method === 'PUT') {
        res.end(JSON.stringify({ ok: true, saved: body ? JSON.parse(body) : null }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const origin = `http://127.0.0.1:${addr.port}`;

  try {
    const client = new HostAdminClient({ origin });

    const current = await client.getMediaConfig();
    assert.deepEqual(current, { stt: { provider: 'openai' }, tts: { provider: 'edge' } });

    const patch = { tts: { provider: 'elevenlabs', voice: 'alloy' } };
    const updated = await client.saveMediaConfig(patch);
    assert.deepEqual(updated, { ok: true, saved: patch });

    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0], {
      method: 'GET',
      url: '/admin/api/media-config',
      csrf: undefined,
      body: null,
    });
    assert.deepEqual(requests[1], {
      method: 'PUT',
      url: '/admin/api/media-config',
      csrf: '1',
      body: patch,
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
