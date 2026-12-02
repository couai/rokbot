import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import {
  BOX_PROVIDER_CODES, BoxProviderError, LocalBoxProvider, createBoxProvider, normalizeBoxState, resolveBoxProvider,
} from '../runtime/box-provider.mjs';
import {
  InstaboxBoxProvider, InstaboxClient, backoffDelay, createInstaboxProvider, imagePullScript,
  readInstaboxConfig, redact, summarizeMachine,
} from '../runtime/instabox-provider.mjs';

const KEY = 'ibk_test_0123456789abcdefghij';
const MACHINE = 'm_agrc2yo4ehyvfmw4va36ugpnrm';

// A tiny stand-in for the Instabox API. Every request is recorded; responses are scripted.
async function mockInstabox(handler) {
  const calls = [];
  const server = http.createServer((request, response) => {
    let raw = '';
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const call = { method: request.method, path: request.url, headers: request.headers, body: raw ? JSON.parse(raw) : undefined };
      calls.push(call);
      const result = handler(call, calls.length - 1);
      if (result === 'reset') { request.socket.destroy(); return; }
      const [status, payload] = result ?? [200, {}];
      const text = payload === undefined ? '' : JSON.stringify(payload);
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(text);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    calls,
    baseUrl: `http://127.0.0.1:${port}`,
    async close() { await new Promise(resolve => server.close(resolve)); },
  };
}

function config(overrides = {}) {
  return {
    apiKey: KEY, baseUrl: 'https://api.instabox.sh', machineId: MACHINE, gatewayPort: 8443,
    allowDestroy: false, requestTimeoutMs: 5_000, readyTimeoutMs: 5_000, retries: 3, retryBaseMs: 1, retryMaxMs: 2,
    ...overrides,
  };
}

function providerFor(server, overrides = {}, deps = {}) {
  // InstaboxClient takes the base URL verbatim; the https-only rule lives in readInstaboxConfig.
  const cfg = config({ baseUrl: server.baseUrl, ...overrides });
  return new InstaboxBoxProvider(cfg, { sleep: async () => {}, ...deps });
}

function machine(state, ready = true) {
  return { id: MACHINE, name: 'box-test', state, desiredState: state === 'stopped' ? 'stopped' : 'running', runtime: { ready } };
}

// ---------------------------------------------------------------- config

test('createBoxProvider defaults to the local provider and keeps today\'s behaviour', async () => {
  const provider = await resolveBoxProvider({ ROKBOT_BOX_HOST: 'box', ROKBOT_BOX_TOKEN: 'local' });
  assert.ok(provider instanceof LocalBoxProvider);
  assert.equal(provider.id(), 'local');
  const running = await provider.ensureRunning();
  assert.equal(running.state, 'running');
  assert.equal(running.managed, 'compose');
  await assert.rejects(() => provider.exec('ls'), /does not support exec/);
  await assert.rejects(() => provider.suspend(), /does not support suspend/);
});

test('createBoxProvider refuses an unknown provider instead of falling back', () => {
  assert.throws(() => createBoxProvider({ ROKBOT_BOX_PROVIDER: 'aws' }), error =>
    error instanceof BoxProviderError && error.code === BOX_PROVIDER_CODES.UNSUPPORTED);
});

test('createBoxProvider selects instabox and fails loudly without a key', async () => {
  await assert.rejects(() => resolveBoxProvider({ ROKBOT_BOX_PROVIDER: 'instabox' }), error =>
    error.code === BOX_PROVIDER_CODES.API_KEY_MISSING && !error.message.includes('ibk_'));
});

test('readInstaboxConfig rejects malformed keys and non-https bases without echoing the key', () => {
  assert.throws(() => readInstaboxConfig({ INSTABOX_API_KEY: 'nope' }), error =>
    error.code === BOX_PROVIDER_CODES.UNAUTHORIZED && !error.message.includes('nope'));
  assert.throws(() => readInstaboxConfig({ INSTABOX_API_KEY: KEY, INSTABOX_BASE_URL: 'http://api.example' }), error =>
    error.code === BOX_PROVIDER_CODES.BAD_RESPONSE);
  const ok = readInstaboxConfig({ INSTABOX_API_KEY: KEY, INSTABOX_MACHINE_ID: 'box-test' });
  assert.equal(ok.machineId, 'box-test');
  assert.equal(ok.allowDestroy, false);
});

test('createInstaboxProvider builds a provider from the environment', () => {
  const provider = createInstaboxProvider({ INSTABOX_API_KEY: KEY, INSTABOX_MACHINE_ID: MACHINE });
  assert.equal(provider.id(), 'instabox');
  assert.equal(provider.describe().machineId, MACHINE);
});

// ---------------------------------------------------------------- state mapping

test('normalizeBoxState maps Instabox words onto the Host vocabulary', () => {
  assert.equal(normalizeBoxState('running'), 'running');
  assert.equal(normalizeBoxState('suspended'), 'suspended');
  assert.equal(normalizeBoxState('paused'), 'suspended');
  assert.equal(normalizeBoxState('stopped'), 'stopped');
  for (const word of ['creating', 'restoring', 'resuming', 'starting', 'waking', 'pending']) {
    assert.equal(normalizeBoxState(word), 'starting', word);
  }
  assert.equal(normalizeBoxState('sideways'), 'unknown');
  assert.equal(normalizeBoxState(undefined), 'unknown');
});

test('a running machine that is not ready yet reports starting', async () => {
  const server = await mockInstabox(() => [200, machine('running', false)]);
  try {
    const provider = providerFor(server);
    const status = await provider.status();
    assert.equal(status.state, 'starting');
  } finally { await server.close(); }
});

test('summarizeMachine keeps only what the provider needs', () => {
  const summary = summarizeMachine({ ...machine('running'), spec: { vcpus: 4 } });
  assert.deepEqual(summary, { id: MACHINE, name: 'box-test', state: 'running', desiredState: 'running', ready: true, operationId: null });
});

// ---------------------------------------------------------------- auth and errors

test('requests carry the API key header and never a Bearer token', async () => {
  const server = await mockInstabox(() => [200, machine('running')]);
  try {
    const provider = providerFor(server);
    await provider.status();
    assert.equal(server.calls[0].headers['x-api-key'], KEY);
    assert.equal(server.calls[0].headers.authorization, undefined);
  } finally { await server.close(); }
});

test('401 and 403 fail immediately with a redacted message', async () => {
  const server = await mockInstabox(() => [403, { error: { code: 'permission_denied', message: `bad key ${KEY}`, requestId: 'req_1' } }]);
  try {
    const provider = providerFor(server);
    await assert.rejects(() => provider.status(), error => {
      assert.equal(error.code, BOX_PROVIDER_CODES.UNAUTHORIZED);
      assert.equal(error.status, 403);
      assert.ok(!error.message.includes(KEY), 'the key must not appear in the error');
      assert.equal(error.detail.requestId, 'req_1');
      return true;
    });
    assert.equal(server.calls.length, 1, 'authorization errors are not retried');
  } finally { await server.close(); }
});

test('404 maps to machine-not-found and is not retried', async () => {
  const server = await mockInstabox(() => [404, { error: { code: 'not_found', message: 'no such machine' } }]);
  try {
    const provider = providerFor(server);
    await assert.rejects(() => provider.status(), error => error.code === BOX_PROVIDER_CODES.MACHINE_NOT_FOUND);
    assert.equal(server.calls.length, 1);
  } finally { await server.close(); }
});

// ---------------------------------------------------------------- retries

test('a connection reset is retried with backoff and then succeeds', async () => {
  const server = await mockInstabox((call, index) => (index < 2 ? 'reset' : [200, machine('running')]));
  const delays = [];
  try {
    const provider = providerFor(server, {}, { sleep: async ms => { delays.push(ms); } });
    const status = await provider.status();
    assert.equal(status.state, 'running');
    assert.equal(server.calls.length, 3);
    assert.equal(delays.length, 2);
  } finally { await server.close(); }
});

test('a retryable 503 is retried; a 400 is not', async () => {
  let attempt = 0;
  const server = await mockInstabox(() => (attempt++ === 0 ? [503, { error: { code: 'unavailable', message: 'busy' } }] : [200, machine('running')]));
  try {
    const provider = providerFor(server);
    assert.equal((await provider.status()).state, 'running');
    assert.equal(server.calls.length, 2);
  } finally { await server.close(); }

  const bad = await mockInstabox(() => [400, { error: { code: 'bad_request', message: 'unknown_field' } }]);
  try {
    await assert.rejects(() => providerFor(bad).status(), error => error.code === BOX_PROVIDER_CODES.BAD_RESPONSE);
    assert.equal(bad.calls.length, 1);
  } finally { await bad.close(); }
});

test('retries give up after the configured budget', async () => {
  const server = await mockInstabox(() => 'reset');
  try {
    const provider = providerFor(server, { retries: 2 });
    await assert.rejects(() => provider.status(), error => error.code === BOX_PROVIDER_CODES.NETWORK);
    assert.equal(server.calls.length, 3, 'initial attempt plus two retries');
  } finally { await server.close(); }
});

test('backoffDelay grows exponentially, stays capped and is jittered within half', () => {
  const base = 100, max = 1000;
  assert.equal(backoffDelay(0, base, max, () => 1), 100);
  assert.equal(backoffDelay(0, base, max, () => 0), 50);
  assert.equal(backoffDelay(10, base, max, () => 1), max);
});

// ---------------------------------------------------------------- exec

test('exec sends the command with a timeout and returns exit code and stderr', async () => {
  const server = await mockInstabox(() => [200, { stdout: 'out\n', stderr: 'warn\n', exitCode: 3, timedOut: false, truncated: false }]);
  try {
    const provider = providerFor(server);
    const result = await provider.exec('false', { timeoutSeconds: 900 });
    assert.deepEqual(result, { stdout: 'out\n', stderr: 'warn\n', exitCode: 3, timedOut: false, truncated: false });
    assert.equal(server.calls[0].path, `/v1/machines/${MACHINE}/exec`);
    assert.equal(server.calls[0].body.cmd, 'false');
    assert.equal(server.calls[0].body.timeoutSeconds, 600, 'timeout is clamped to the API maximum');
    assert.equal(server.calls[0].body.noHistory, true);
  } finally { await server.close(); }
});

test('execChecked reports a non-zero exit with the redacted stderr', async () => {
  const server = await mockInstabox(() => [200, { stdout: '', stderr: `denied ${KEY}`, exitCode: 2, timedOut: false, truncated: false }]);
  try {
    const provider = providerFor(server);
    await assert.rejects(() => provider.execChecked('ls'), error => {
      assert.equal(error.code, BOX_PROVIDER_CODES.REMOTE_EXIT);
      assert.equal(error.detail.exitCode, 2);
      assert.ok(!error.message.includes(KEY));
      return true;
    });
  } finally { await server.close(); }
});

test('exec explains a connection reset even when retries run out', async () => {
  const server = await mockInstabox(() => 'reset');
  try {
    const provider = providerFor(server, { retries: 1 });
    await assert.rejects(() => provider.exec('ls'), error => {
      assert.equal(error.code, BOX_PROVIDER_CODES.NETWORK);
      assert.match(error.message, /exec failed/);
      return true;
    });
  } finally { await server.close(); }
});

// ---------------------------------------------------------------- lifecycle

test('ensureRunning resumes a suspended machine and publishes the gateway port', async () => {
  let state = 'suspended';
  const server = await mockInstabox(call => {
    if (call.method === 'GET' && call.path === `/v1/machines/${MACHINE}`) return [200, machine(state)];
    if (call.method === 'POST' && call.path.endsWith('/resume')) { state = 'running'; return [202, {}]; }
    if (call.method === 'GET' && call.path.endsWith('/ports')) return [200, { enabled: true, ports: [] }];
    if (call.method === 'POST' && call.path.endsWith('/ports')) {
      return [201, { id: 'pv_1', port: 8443, url: 'https://8443-sbx.instabox.tech', access: 'public' }];
    }
    return [500, {}];
  });
  try {
    const provider = providerFor(server);
    const result = await provider.ensureRunning();
    assert.equal(result.state, 'running');
    assert.equal(result.endpoint, 'https://8443-sbx.instabox.tech');
    const resume = server.calls.find(call => call.path.endsWith('/resume'));
    assert.ok(resume.headers['idempotency-key'], 'lifecycle calls need an Idempotency-Key');
    assert.equal(server.calls[0].method, 'GET', 'ensureRunning never creates a machine');
  } finally { await server.close(); }
});

test('ensureRunning reuses a port that is already published', async () => {
  const server = await mockInstabox(call => {
    if (call.path === `/v1/machines/${MACHINE}`) return [200, machine('running')];
    if (call.path.endsWith('/ports')) return [200, { enabled: true, ports: [{ port: 8443, protocol: 'http', url: 'https://8443-sbx.instabox.tech', access: 'public' }] }];
    return [500, {}];
  });
  try {
    const result = await providerFor(server).ensureRunning();
    assert.equal(result.endpoint, 'https://8443-sbx.instabox.tech');
    assert.ok(!server.calls.some(call => call.method === 'POST'), 'no new publication when the port exists');
  } finally { await server.close(); }
});

test('ensureRunning gives up after the ready budget with a retryable timeout', async () => {
  const server = await mockInstabox(() => [200, machine('starting', false)]);
  try {
    const provider = providerFor(server, { readyTimeoutMs: 0 });
    await assert.rejects(() => provider.ensureRunning(), error => error.code === BOX_PROVIDER_CODES.TIMEOUT && error.retryable);
  } finally { await server.close(); }
});

test('suspend posts to the suspend route', async () => {
  const server = await mockInstabox(() => [202, {}]);
  try {
    await providerFor(server).suspend();
    assert.equal(server.calls[0].path, `/v1/machines/${MACHINE}/suspend`);
    assert.ok(server.calls[0].headers['idempotency-key']);
  } finally { await server.close(); }
});

test('destroy is refused unless explicitly allowed', async () => {
  const server = await mockInstabox(() => [202, {}]);
  try {
    await assert.rejects(() => providerFor(server).destroy(), error => error.code === BOX_PROVIDER_CODES.UNSUPPORTED);
    assert.equal(server.calls.length, 0, 'no delete request leaves the process');
  } finally { await server.close(); }
});

test('destroy with INSTABOX_ALLOW_DESTROY sends the confirmation header', async () => {
  const server = await mockInstabox(() => [202, {}]);
  try {
    await providerFor(server, { allowDestroy: true }).destroy();
    assert.equal(server.calls[0].method, 'DELETE');
    assert.equal(server.calls[0].headers['x-confirm-delete'], MACHINE);
  } finally { await server.close(); }
});

// ---------------------------------------------------------------- image and box

test('imagePullScript retries the pull and prints the failure reason', () => {
  const script = imagePullScript('ghcr.io/hongfaqiu/rokbot-box-input:7891cb0', { attempts: 3 });
  assert.match(script, /docker pull ghcr\.io\/hongfaqiu\/rokbot-box-input:7891cb0/);
  assert.match(script, /while \[ \$i -lt 3 \]/);
  assert.match(script, /tail -n 20 "\$log" >&2/);
  assert.throws(() => imagePullScript('rm -rf /'), error => error.code === BOX_PROVIDER_CODES.BAD_RESPONSE);
});

test('pullImage surfaces the docker failure reason', async () => {
  const server = await mockInstabox(() => [200, { stdout: '', stderr: 'pull of x failed\nread: connection reset by peer', exitCode: 1, timedOut: false, truncated: false }]);
  try {
    await assert.rejects(() => providerFor(server).pullImage('ghcr.io/hongfaqiu/rokbot-box-input:7891cb0'), error => {
      assert.equal(error.code, BOX_PROVIDER_CODES.IMAGE_PULL);
      assert.match(error.message, /connection reset by peer/);
      return true;
    });
  } finally { await server.close(); }
});

test('ensureBox pulls the image and starts the container when it is not running', async () => {
  const seen = [];
  const server = await mockInstabox(call => {
    seen.push(call.body?.cmd ?? '');
    if (call.body?.cmd?.startsWith('docker inspect')) return [200, { stdout: 'false\n', stderr: '', exitCode: 0, timedOut: false, truncated: false }];
    if (call.body?.cmd?.startsWith('docker run')) return [200, { stdout: 'cid123\n', stderr: '', exitCode: 0, timedOut: false, truncated: false }];
    return [200, { stdout: 'pulled ok', stderr: '', exitCode: 0, timedOut: false, truncated: false }];
  });
  try {
    const box = await providerFor(server).ensureBox({ image: 'ghcr.io/hongfaqiu/rokbot-box-input:7891cb0' });
    assert.equal(box.reused, false);
    assert.equal(box.containerId, 'cid123');
    assert.ok(seen.some(cmd => cmd.includes('docker pull ghcr.io/hongfaqiu/rokbot-box-input:7891cb0')), 'image is pulled with retry');
    assert.ok(seen.some(cmd => cmd.startsWith('docker run -d --name')));
  } finally { await server.close(); }
});

test('ensureBox reuses a running container without starting another', async () => {
  const calls = [];
  const server = await mockInstabox(call => {
    calls.push(call.body?.cmd ?? '');
    if (call.body?.cmd?.startsWith('docker inspect')) return [200, { stdout: 'true\n', stderr: '', exitCode: 0, timedOut: false, truncated: false }];
    return [200, { stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }];
  });
  try {
    const box = await providerFor(server).ensureBox({ image: 'ghcr.io/hongfaqiu/rokbot-box-input:7891cb0' });
    assert.equal(box.reused, true);
    assert.ok(!calls.some(cmd => cmd.startsWith('docker run')));
  } finally { await server.close(); }
});

// ---------------------------------------------------------------- redaction

test('redact removes API, port and bearer tokens', () => {
  assert.equal(redact(`key ${KEY} and ibp_abcdefgh12345 and Bearer abc.def-ghi`), 'key ibk_<redacted> and ibp_<redacted> and Bearer <redacted>');
  assert.equal(redact('plain text'), 'plain text');
});

test('a client keeps a request count so a caller can tell it retried', async () => {
  const server = await mockInstabox((call, index) => (index === 0 ? [503, { error: { message: 'unavailable' } }] : [200, machine('running')]));
  try {
    const client = new InstaboxClient(config({ baseUrl: server.baseUrl }), { sleep: async () => {} });
    await client.request('GET', `/v1/machines/${MACHINE}`);
    assert.equal(client.stats.requests, 2);
    assert.equal(client.stats.retries, 1);
  } finally { await server.close(); }
});
