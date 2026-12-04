import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HostSupervisor } from '../deploy/host-supervisor.mjs';

const dependencies = existsSync(new URL('../server/node_modules/ws/package.json', import.meta.url));

async function reservePort() {
  const probe = createNetServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

async function pollUntil(fn, { timeoutMs = 10_000, intervalMs = 40, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last.done) return last.value;
    await delay(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(last)}`);
}

function modelPayload(model) {
  return {
    version: 1,
    providers: [
      {
        id: 'primary',
        name: 'Primary Provider',
        apiFormat: 'openai',
        baseUrl: 'http://127.0.0.1:18999/v1',
        apiKey: 'test-key-force-reload-001',
      },
    ],
    profiles: [
      {
        id: 'fast',
        name: 'Fast Profile',
        providerId: 'primary',
        model,
        efforts: ['low', 'medium'],
        contextWindowTokens: 64000,
        summaryThresholdTokens: 48000,
      },
    ],
    defaultRoute: { profileId: 'fast', effort: 'low', fallbacks: [] },
    botRoutes: {},
  };
}

test('POST /local/model/reload/force auth, 409 state guard, rate limit, and localReloadStatus fields', { skip: !dependencies && 'run npm ci --prefix host/server' }, async t => {
  const { createSelfHostServer } = await import('../server/index.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-force-api-'));
  const modelEnvPath = join(dir, 'model.env');

  let coreMode = 'unreachable';
  const mockCore = http.createServer((req, res) => {
    if (coreMode === 'error') {
      res.writeHead(503).end();
      return;
    }
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(
        coreMode === 'idle'
          ? { ok: true, pid: process.pid, isBusy: false, runningTurns: 0 }
          : { ok: true, pid: process.pid, isBusy: true, runningTurns: 3 },
      ));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => mockCore.listen(0, '127.0.0.1', resolve));
  const corePort = mockCore.address().port;

  let forceHookCount = 0;
  const host = await createSelfHostServer({
    dataDir: dir,
    modelFile: modelEnvPath,
    hostUrl: `http://127.0.0.1:${corePort}`,
    vncUrl: `http://127.0.0.1:${corePort}`,
    forkVncUrl: `http://127.0.0.1:${corePort}`,
    internalToken: 'f'.repeat(40),
    forceGraceMs: 1200,
    onModelForceReload: () => { forceHookCount++; },
  });
  await host.start(0, '127.0.0.1');

  t.after(async () => {
    await host.close();
    await new Promise(resolve => mockCore.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  await host.auth.setup(host.auth.setupKey, 'AdminPass1234');
  const adminDev = await host.auth.pair({
    password: 'AdminPass1234',
    deviceName: 'Admin Desktop',
    platform: 'desktop',
  });
  const adminDev2 = await host.auth.pair({
    password: 'AdminPass1234',
    deviceName: 'Admin Laptop',
    platform: 'desktop',
  });
  const pairingKey = (await host.auth.createPairing()).pairingKey;
  const guestDev = await host.auth.pair({
    pairingKey,
    deviceName: 'Guest Desktop',
    platform: 'desktop',
  });
  await host.auth.createUser({ username: 'bob', password: 'BobPass1234', role: 'member' });
  const memberDev = await host.auth.pair({
    username: 'bob',
    password: 'BobPass1234',
    deviceName: 'Bob Phone',
    platform: 'ios',
  });

  const origin = `http://127.0.0.1:${host.server.address().port}`;
  const call = (path, token, { method = 'GET', body, headers = {} } = {}) => fetch(origin + path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  // Core idle -> runningTurns: 0; core busy -> runningTurns: 3; core 503 -> runningTurns: null
  coreMode = 'idle';
  const idleStatus = await (await call('/local/status', adminDev.token)).json();
  assert.equal(idleStatus.reload.status, 'none');
  assert.equal(idleStatus.reload.runningTurns, 0);
  assert.equal(idleStatus.reload.forceable, false);
  assert.equal(idleStatus.reload.forceRequestedAt, null);

  coreMode = 'busy';
  const busyStatus = await (await call('/local/status', adminDev.token)).json();
  assert.equal(busyStatus.reload.runningTurns, 3);

  coreMode = 'error';
  const errCoreStatus = await (await call('/local/status', adminDev.token)).json();
  assert.equal(errCoreStatus.reload.runningTurns, null);

  // Unreachable core also reports runningTurns: null (never fabricated)
  await new Promise(resolve => mockCore.close(resolve));
  const initialStatus = await (await call('/local/status', adminDev.token)).json();
  assert.equal(initialStatus.reload.status, 'none');
  assert.equal(initialStatus.reload.runningTurns, null);
  assert.equal(initialStatus.reload.forceable, false);
  assert.equal(initialStatus.reload.forceRequestedAt, null);

  // Status !== 'waiting' returns 409 with appCode 'reload-not-waiting'
  const noneForce = await call('/local/model/reload/force', adminDev.token, { method: 'POST', body: {} });
  assert.equal(noneForce.status, 409);
  const noneJson = await noneForce.json();
  assert.equal(noneJson.code, 'reload-not-waiting');

  const noneForceEn = await call('/local/model/reload/force', adminDev2.token, {
    method: 'POST',
    body: {},
    headers: { 'accept-language': 'en' },
  });
  assert.equal(noneForceEn.status, 409);
  assert.equal(noneForceEn.headers.get('x-rokbot-error'), 'reload-not-waiting');

  // Save model -> status becomes waiting
  const putRes = await call('/local/model', adminDev.token, {
    method: 'PUT',
    body: modelPayload('gpt-force-1'),
  });
  assert.equal(putRes.status, 200);
  const putJson = await putRes.json();
  assert.equal(putJson.reload.status, 'waiting');
  assert.equal(putJson.reload.forceable, true);
  assert.equal(putJson.reload.forceRequestedAt, null);
  const rev1 = putJson.reload.revision;

  // Non-admin member -> 403 and local/status reports forceable: false
  const memberStatus = await (await call('/local/status', memberDev.token)).json();
  assert.equal(memberStatus.reload.status, 'waiting');
  assert.equal(memberStatus.reload.forceable, false);
  const memberForce = await call('/local/model/reload/force', memberDev.token, { method: 'POST' });
  assert.equal(memberForce.status, 403);

  // Pairing-key device without step-up admin password -> 403 from authorizeDeviceModel and forceable: false on /local/status
  const guestStatus = await (await call('/local/status', guestDev.token)).json();
  assert.equal(guestStatus.reload.status, 'waiting');
  assert.equal(guestStatus.reload.forceable, false);
  const guestForce = await call('/local/model/reload/force', guestDev.token, { method: 'POST' });
  assert.equal(guestForce.status, 403);

  // Admin while status === 'waiting' -> 202 + writes model-reload-force.json + triggers hook
  const forceRes1 = await call('/local/model/reload/force', adminDev.token, { method: 'POST' });
  assert.equal(forceRes1.status, 202);
  const forceJson1 = await forceRes1.json();
  assert.equal(forceJson1.ok, true);
  assert.equal(forceJson1.reload.status, 'waiting');
  assert.equal(forceJson1.reload.forceable, true);
  assert.equal(typeof forceJson1.reload.forceRequestedAt, 'string');
  assert.equal(forceHookCount, 1);

  const forceFile = JSON.parse(await readFile(join(dir, 'model-reload-force.json'), 'utf8'));
  assert.equal(forceFile.revision, rev1);
  assert.equal(forceFile.graceMs, 1200);
  assert.equal(forceFile.requestedAt, forceJson1.reload.forceRequestedAt);
  assert.equal(forceFile.requestedBy.deviceId, adminDev.deviceId);

  // GET /local/status & GET /local/model both expose forceRequestedAt and forceable
  const statusWaiting = await (await call('/local/status', adminDev.token)).json();
  assert.equal(statusWaiting.reload.forceRequestedAt, forceFile.requestedAt);
  assert.equal(statusWaiting.reload.forceable, true);
  const modelWaiting = await (await call('/local/model', adminDev.token)).json();
  assert.equal(modelWaiting.reload.forceRequestedAt, forceFile.requestedAt);
  assert.equal(modelWaiting.reload.forceable, true);

  // Idempotent repeat does not reset requestedAt
  await delay(20);
  const forceRes2 = await call('/local/model/reload/force', adminDev.token, { method: 'POST' });
  assert.equal(forceRes2.status, 202);
  const forceJson2 = await forceRes2.json();
  assert.equal(forceJson2.reload.forceRequestedAt, forceFile.requestedAt);

  // Applied / error states reject with 409 reload-not-waiting
  await writeFile(join(dir, 'model-reload-status.json'), JSON.stringify({
    revision: rev1,
    status: 'applied',
    updatedAt: new Date().toISOString(),
  }));
  const appliedStatus = await (await call('/local/status', adminDev.token)).json();
  assert.equal(appliedStatus.reload.status, 'applied');
  assert.equal(appliedStatus.reload.forceable, false);
  assert.equal(appliedStatus.reload.forceRequestedAt, null);

  const appliedForce = await call('/local/model/reload/force', adminDev.token, { method: 'POST' });
  assert.equal(appliedForce.status, 409);
  assert.equal((await appliedForce.json()).code, 'reload-not-waiting');

  await writeFile(join(dir, 'model-reload-status.json'), JSON.stringify({
    revision: rev1,
    status: 'error',
    message: 'Boot failed',
    updatedAt: new Date().toISOString(),
  }));
  const errorForce = await call('/local/model/reload/force', adminDev.token, { method: 'POST' });
  assert.equal(errorForce.status, 409);
  assert.equal((await errorForce.json()).code, 'reload-not-waiting');

  // Rate limit (>5 calls per minute) returns 429
  const limited = await call('/local/model/reload/force', adminDev.token, { method: 'POST' });
  assert.equal(limited.status, 429);
});

test('HostSupervisor force-reload drains within graceMs and forcibly restarts on grace timeout', { skip: !dependencies && 'run npm ci --prefix host/server' }, async t => {
  const { createSelfHostServer } = await import('../server/index.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-force-sup-'));
  const childPort = await reservePort();
  const hostUrl = `http://127.0.0.1:${childPort}`;
  const internalToken = 'e'.repeat(40);
  const childEntry = join(dir, 'mock-busy-host.mjs');
  const bootLog = join(dir, 'boots.jsonl');
  const controlFile = join(dir, 'child-control.json');
  const modelEnvPath = join(dir, 'model.env');

  await writeFile(controlFile, JSON.stringify({ runningTurns: 1, drainOnFreeze: false }));
  await writeFile(childEntry, `
import http from 'node:http';
import { appendFileSync, readFileSync } from 'node:fs';

const envText = readFileSync(process.env.ROKBOT_MODEL_ENV, 'utf8');
const values = Object.fromEntries(
  envText.split(/\\r?\\n/).filter(l => l.includes('=') && !l.startsWith('#')).map(l => {
    const idx = l.indexOf('=');
    return [l.slice(0, idx), l.slice(idx + 1)];
  }),
);
const model = values.OPENAI_MODEL || '';
let frozen = false;
let prepareCalls = 0;

function readControl() {
  try { return JSON.parse(readFileSync(process.env.TEST_CONTROL_FILE, 'utf8')); }
  catch { return { runningTurns: 0, drainOnFreeze: false }; }
}

appendFileSync(process.env.TEST_BOOT_LOG, JSON.stringify({ pid: process.pid, model }) + '\\n');

const server = http.createServer((req, res) => {
  if (req.headers.authorization !== 'Bearer ' + process.env.TEST_INTERNAL_TOKEN) {
    res.writeHead(401).end();
    return;
  }
  const ctrl = readControl();
  if (req.method === 'GET' && req.url === '/health') {
    const turns = Number(ctrl.runningTurns ?? 0);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, pid: process.pid, isBusy: turns > 0, runningTurns: turns }));
    return;
  }
  if (req.method === 'POST' && req.url === '/prepare-upgrade') {
    frozen = true;
    prepareCalls++;
    const turns = ctrl.drainOnFreeze && prepareCalls >= 2 ? 0 : Number(ctrl.runningTurns ?? 0);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ quiescing: frozen, runningTurns: turns }));
    return;
  }
  res.writeHead(404).end();
});
server.listen(Number(process.env.TEST_CHILD_PORT), '127.0.0.1');
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, () => {
    appendFileSync(process.env.TEST_BOOT_LOG, JSON.stringify({ event: 'stop', pid: process.pid, model, frozen, prepareCalls }) + '\\n');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 250).unref();
  });
}
`);

  let supervisor;
  const host = await createSelfHostServer({
    dataDir: dir,
    modelFile: modelEnvPath,
    hostUrl,
    vncUrl: hostUrl,
    forkVncUrl: hostUrl,
    internalToken,
    forceGraceMs: 250,
    onModelSaved: () => supervisor?.wake(),
    onModelForceReload: () => supervisor?.wake(),
  });
  await host.start(0, '127.0.0.1');

  supervisor = new HostSupervisor({
    dataDir: dir,
    hostUrl,
    internalToken,
    entry: childEntry,
    env: {
      ...process.env,
      ROKBOT_MODEL_ENV: modelEnvPath,
      TEST_CHILD_PORT: String(childPort),
      TEST_BOOT_LOG: bootLog,
      TEST_CONTROL_FILE: controlFile,
      TEST_INTERNAL_TOKEN: internalToken,
    },
    isConfigured: async () => {
      const m = await host.models.currentOrEmpty();
      return Boolean(m.baseUrl && m.apiKey && m.model);
    },
    pollMs: 45,
    retryMs: 30_000,
    stopMs: 2000,
    startupMs: 5000,
    forceGraceMs: 250,
    log: () => {},
  }).start();

  t.after(async () => {
    await supervisor.stop();
    await host.close();
    await rm(dir, { recursive: true, force: true });
  });

  await host.auth.setup(host.auth.setupKey, 'AdminPass1234');
  const { token } = await host.auth.pair({
    password: 'AdminPass1234',
    deviceName: 'Force Sup Device',
    platform: 'desktop',
  });
  const origin = `http://127.0.0.1:${host.server.address().port}`;
  const call = (path, { method = 'GET', body } = {}) => fetch(origin + path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  // Boot initial model-v1 while child stays busy (runningTurns: 1)
  const put1 = await (await call('/local/model', { method: 'PUT', body: modelPayload('model-v1') })).json();
  await pollUntil(async () => {
    const body = await (await call('/local/model')).json();
    return { done: body.reload.status === 'applied' && body.reload.revision === put1.reload.revision, value: body };
  }, { label: 'v1 applied' });

  // Scenario A: Busy host blocks normal reload, then force-reload drains cleanly within graceMs
  const put2 = await (await call('/local/model', { method: 'PUT', body: modelPayload('model-v2') })).json();
  assert.equal(put2.reload.status, 'waiting');
  assert.equal(put2.reload.runningTurns, 1);
  assert.equal(put2.reload.forceable, true);

  await delay(150);
  const stillWaiting = await (await call('/local/model')).json();
  assert.equal(stillWaiting.reload.status, 'waiting');
  assert.equal(stillWaiting.reload.runningTurns, 1);

  await writeFile(controlFile, JSON.stringify({ runningTurns: 1, drainOnFreeze: true }));
  const force2 = await call('/local/model/reload/force', { method: 'POST' });
  assert.equal(force2.status, 202);

  const applied2 = await pollUntil(async () => {
    const body = await (await call('/local/model')).json();
    return { done: body.reload.status === 'applied' && body.reload.revision === put2.reload.revision, value: body };
  }, { label: 'v2 drained within grace' });
  assert.equal(applied2.reload.forceRequestedAt, null);
  assert.equal(existsSync(join(dir, 'model-reload-force.json')), false);

  // Scenario B: Busy host never drains -> grace timeout forces stopHost() + restart + applied ("已强制应用")
  await writeFile(controlFile, JSON.stringify({ runningTurns: 2, drainOnFreeze: false }));
  const put3 = await (await call('/local/model', { method: 'PUT', body: modelPayload('model-v3') })).json();
  assert.equal(put3.reload.status, 'waiting');
  assert.equal(put3.reload.runningTurns, 2);

  const force3 = await call('/local/model/reload/force', { method: 'POST' });
  assert.equal(force3.status, 202);
  const force3Json = await force3.json();
  assert.ok(force3Json.reload.forceRequestedAt);

  const applied3 = await pollUntil(async () => {
    const body = await (await call('/local/model')).json();
    return { done: body.reload.status === 'applied' && body.reload.revision === put3.reload.revision, value: body };
  }, { label: 'v3 force applied after grace timeout' });
  assert.equal(applied3.reload.forceRequestedAt, null);
  assert.equal(existsSync(join(dir, 'model-reload-force.json')), false);

  // Verify status file message persists across subsequent ticks without triggering a second restart
  await delay(150);
  const statusFile = JSON.parse(await readFile(join(dir, 'model-reload-status.json'), 'utf8'));
  assert.equal(statusFile.revision, put3.reload.revision);
  assert.equal(statusFile.status, 'applied');
  assert.equal(statusFile.message, '已强制应用');

  // Scenario C: Stale model-reload-force.json for an already-applied revision is ignored & cleaned up without restarting Host
  await writeFile(join(dir, 'model-reload-force.json'), JSON.stringify({
    revision: put3.reload.revision,
    requestedAt: new Date().toISOString(),
    graceMs: 0,
  }));
  supervisor.wake();
  await pollUntil(async () => ({
    done: !existsSync(join(dir, 'model-reload-force.json')),
    value: existsSync(join(dir, 'model-reload-force.json')),
  }), { label: 'stale force file cleaned up' });
  await delay(150);

  const logEntries = (await readFile(bootLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const boots = logEntries.filter(entry => !entry.event);
  const stops = logEntries.filter(entry => entry.event === 'stop');
  assert.deepEqual(boots.map(b => b.model), ['model-v1', 'model-v2', 'model-v3']);
  assert.equal(stops.length, 2);
  assert.equal(stops[0].frozen, true);
  assert.equal(stops[1].frozen, true);
  assert.ok(stops[1].prepareCalls >= 2, 'supervisor polled /prepare-upgrade during graceMs before forcing stop');
});
