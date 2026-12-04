// Call settings (the gear in the call bar): the Host lists the voices an administrator offered for
// the current provider, accepts a per-call voice choice on /local/voice/session and applies a new
// choice to the caller's active call (/local/voice/preference).
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const dependencies = existsSync(new URL('../server/node_modules/ws/package.json', import.meta.url));

test('call voice options, session voice validation and live preference over HTTP', { skip: !dependencies && 'host/server dependencies are not installed' }, async t => {
  const { createSelfHostServer } = await import('../server/index.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-voice-call-settings-'));
  const core = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('null'); });
  await new Promise(resolve => core.listen(0, '127.0.0.1', resolve));
  const coreUrl = `http://127.0.0.1:${core.address().port}`;
  const host = await createSelfHostServer({ dataDir: dir, hostUrl: coreUrl, vncUrl: coreUrl, forkVncUrl: coreUrl,
    internalToken: 'c'.repeat(40), speechEnv: {} });
  await host.start(0, '127.0.0.1');
  t.after(async () => {
    await host.close();
    await new Promise(resolve => core.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${host.server.address().port}`;
  await host.auth.setup(host.auth.setupKey, 'AdminPass123');
  const { token } = await host.auth.pair({ password: 'AdminPass123', deviceName: 'Mac', platform: 'desktop' });
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
  const call = (method, path, body) => fetch(`${origin}${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });

  assert.equal((await fetch(`${origin}/local/voice/options`)).status, 401);
  // The web client's own listener passes both routes to the device check (401), not 404.
  const webOrigin = `http://127.0.0.1:${host.webServer.address().port}`;
  for (const [method, path] of [['GET', '/local/voice/options'], ['PUT', '/local/voice/preference']])
    assert.equal((await fetch(`${webOrigin}${path}`, { method, headers: { 'x-rokbot-web': '1', 'content-type': 'application/json' },
      ...(method === 'PUT' ? { body: '{}' } : {}) })).status, 401, path);
  // Not configured yet: nothing to choose.
  assert.deepEqual((await (await call('GET', '/local/voice/options')).json()).voices, []);

  await host.voiceConfig.save({ enabled: true, tts: {
    provider: 'openai', endpoint: 'https://voice.example.invalid/v1/audio/speech', apiKey: 'fixture-key', model: 'm', voice: 'alloy',
  }, selection: { enabled: true, candidates: [
    { id: 'warm', name: '温柔女声', provider: 'openai', voice: 'nova', keywords: ['陪伴'], languages: ['zh'] },
    { id: 'fishy', name: 'Fish', provider: 'fish', referenceId: 'ref', keywords: ['x'] },
  ] } });
  const options = await (await call('GET', '/local/voice/options')).json();
  assert.deepEqual(options, { enabled: true, automatic: true, speed: { min: 0.5, max: 2, default: 1 },
    voices: [{ id: 'warm', name: '温柔女声', languages: ['zh'] }] });
  assert.equal(JSON.stringify(options).includes('nova'), false);
  assert.equal(JSON.stringify(options).includes('fixture-key'), false);

  // A malformed choice is rejected before the call is set up.
  for (const voice of [{ id: '../x' }, { speed: 5 }, 'warm'])
    assert.equal((await call('POST', '/local/voice/session', { agentId: 'bot-1', voice })).status, 400);

  // Without an active call the choice is only kept by the client for the next call.
  const idle = await call('PUT', '/local/voice/preference', { agentId: 'bot-1', voice: { id: 'warm', speed: 1.2 } });
  assert.equal(idle.status, 200);
  assert.deepEqual(await idle.json(), { applied: false });
  assert.equal((await call('PUT', '/local/voice/preference', { agentId: 'bot-1', voice: { speed: 9 } })).status, 400);
  assert.equal((await call('PUT', '/local/voice/preference', { voice: {} })).status, 400);
});
