import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { hostname as osHostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  BOX_PROVIDER_CODES,
  registerBoxProviderKind,
  unregisterBoxProviderKind,
} from '../runtime/box-provider.mjs';
import { loadBoxRegistry } from '../runtime/box-registry.mjs';
import { createBotBoxRouter } from '../runtime/box-router.mjs';
import { executionGatewayBaseUrl } from '../runtime/remote-box.mjs';
import { installLocalHarnessBridge, remoteBoxDesktopOptions } from '../runtime/local-harness-bridge.mjs';
import { createExecutionGateway } from '../deploy/execution-gateway.mjs';
import { createSelfHostServer } from '../server/index.mjs';

const REMOTE_GW_TOKEN = 'R'.repeat(44);
const REMOTE_EDGE_COOKIE = '__Host-instabox_port_auth=example-port-token-not-a-secret';
const TEST_API_KEY = 'example-api-key-not-a-secret';

async function listen(server) {
  const sockets = new Set();
  server.on('connection', sock => { sockets.add(sock); sock.once('close', () => sockets.delete(sock)); });
  server._sockets = sockets;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server.address();
}

async function close(server) {
  for (const sock of server._sockets ?? []) sock.destroy();
  server.closeAllConnections?.();
  if (server.listening) await new Promise(resolve => server.close(resolve));
}

function createMockExecDaemon(machineHostname, { expectedToken = 'local' } = {}) {
  return http.createServer((req, res) => {
    if (expectedToken && req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unauthorized' }));
    }
    if (req.url === '/agent.v1.ControlService/Exec') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const parsed = body ? JSON.parse(body) : [];
        const cmd = parsed?.[0]?.shellStreamArgs?.command ?? '';
        const out = cmd.includes('hostname') ? `${machineHostname}\n` : `ran:${cmd}@${machineHostname}\n`;
        const b64 = Buffer.from(out, 'utf8').toString('base64');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          `${JSON.stringify({ event: { case: 'stdout', value: { data: b64, encoding: 'base64' } } })}\n` +
          `${JSON.stringify({ event: { case: 'exit', value: { exitCode: 0 } } })}\n`,
        );
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
}

async function readAllDiskText(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  let acc = '';
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) acc += await readAllDiskText(full);
    else acc += await readFile(full, 'utf8').catch(() => '');
  }
  return acc;
}

test('executionGatewayBaseUrl honors per-endpoint executionUrl without mutating process.env', () => {
  const env = { ROKBOT_EXECUTION_URL: 'https://global.example.test' };
  // Per-endpoint gateway URL overrides global env
  assert.equal(
    executionGatewayBaseUrl({ host: 'x', port: 1337, executionUrl: 'https://box-b.example.test' }, env),
    'https://box-b.example.test/exec',
  );
  assert.equal(
    executionGatewayBaseUrl({ host: 'x', port: 1339, executionUrl: 'https://box-b.example.test' }, env),
    'https://box-b.example.test/windows',
  );
  assert.equal(
    executionGatewayBaseUrl({ host: 'x', port: 14003, executionUrl: 'https://box-b.example.test' }, env),
    'https://box-b.example.test/exec-fork/3',
  );
  // Explicit executionUrl: null routes directly to TCP host:port, bypassing global ROKBOT_EXECUTION_URL
  assert.equal(
    executionGatewayBaseUrl({ host: '127.0.0.1', port: 19337, executionUrl: null }, env),
    'http://127.0.0.1:19337',
  );
  // Omitted executionUrl keeps backward-compatible global env fallback
  assert.equal(
    executionGatewayBaseUrl({ host: '127.0.0.1', port: 1337 }, env),
    'https://global.example.test/exec',
  );
});

test('BotBoxRouter routes local box, remote execution-gateway box, no-box mode, and unavailable box distinctly', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rokbot-multibox-route-'));
  const agentsDir = join(dataDir, 'host-data', 'agents');
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  // 1. Local direct exec daemon returning hostname "box-local-machine"
  const localDaemon = createMockExecDaemon('box-local-machine', { expectedToken: 'local' });
  const localAddr = await listen(localDaemon);
  t.after(() => close(localDaemon));

  // 2. Remote exec daemon behind a real ExecutionGateway + simulated private edge cookie returning "box-remote-machine"
  const remoteDaemon = createMockExecDaemon('box-remote-machine', { expectedToken: 'local' });
  const remoteDaemonAddr = await listen(remoteDaemon);
  t.after(() => close(remoteDaemon));

  const gateway = createExecutionGateway({
    token: REMOTE_GW_TOKEN,
    boxHost: '127.0.0.1',
    boxToken: 'local',
    ports: {
      exec: remoteDaemonAddr.port,
      windows: remoteDaemonAddr.port,
      desktop: remoteDaemonAddr.port,
      fork: remoteDaemonAddr.port,
    },
  });
  const gwAddr = await gateway.start(0, '127.0.0.1');
  t.after(() => gateway.close());

  const edge = http.createServer((req, res) => {
    if (req.headers.cookie !== REMOTE_EDGE_COOKIE) {
      res.writeHead(401, { 'content-type': 'text/plain' });
      return res.end('Edge cookie required');
    }
    const headers = { ...req.headers, host: `127.0.0.1:${gwAddr.port}` };
    delete headers.cookie;
    const up = http.request({ host: '127.0.0.1', port: gwAddr.port, path: req.url, method: req.method, headers }, upRes => {
      res.writeHead(upRes.statusCode, upRes.headers);
      upRes.pipe(res);
    });
    req.pipe(up);
  });
  const edgeAddr = await listen(edge);
  t.after(() => close(edge));

  // 3. Register both boxes in one Host's BoxRegistry
  const registry = await loadBoxRegistry(dataDir, { agentsRootDir: agentsDir });
  await registry.add({
    id: 'local-box',
    name: 'Local Compose Box',
    kind: 'local',
    isDefault: true,
    endpoint: { host: '127.0.0.1', execPort: localAddr.port, token: 'local' },
  });
  await registry.add({
    id: 'remote-box',
    name: 'Remote Gateway Box',
    kind: 'remote',
    endpoint: {
      url: `http://127.0.0.1:${edgeAddr.port}`,
      privateNetwork: true,
      token: REMOTE_GW_TOKEN,
      edgeCookie: REMOTE_EDGE_COOKIE,
    },
  });

  // 4. Bind three bots: bot-a -> local-box, bot-b -> remote-box, bot-c -> none
  await registry.setBotBinding('bot-a', 'local-box');
  await registry.setBotBinding('bot-b', 'remote-box');
  await registry.setBotBinding('bot-c', 'none');

  const router = createBotBoxRouter({ registry });

  // 5. Execute hostname on bot-a and bot-b -> must return DIFFERENT hostnames
  const resA = await router.execForBot('bot-a', 'hostname');
  const resB = await router.execForBot('bot-b', 'hostname');
  assert.equal(resA.stdout.trim(), 'box-local-machine');
  assert.equal(resA.boxId, 'local-box');
  assert.equal(resB.stdout.trim(), 'box-remote-machine');
  assert.equal(resB.boxId, 'remote-box');
  assert.notEqual(resA.stdout.trim(), resB.stdout.trim());

  // 6. Execute hostname on bot-c (no-box mode) -> runs on local Host machine, desktop returns E_NO_BOX
  const resC = await router.execForBot('bot-c', 'hostname');
  assert.equal(resC.mode, 'local-host');
  assert.equal(resC.boxId, null);
  assert.equal(resC.stdout.trim(), osHostname());

  await assert.rejects(
    () => router.requestDesktopForBot('bot-c', { capability: 'desktop screenshot' }),
    err => err.code === BOX_PROVIDER_CODES.NO_BOX && /none/i.test(err.message),
  );
  await assert.rejects(
    () => router.execForBot('bot-c', 'hostname', { requireBox: true, capability: 'box exec' }),
    err => err.code === BOX_PROVIDER_CODES.NO_BOX,
  );

  // 7. Disable remote-box -> bot-b fails with E_BOX_UNAVAILABLE, NEVER runs on local-box
  await registry.update('remote-box', { enabled: false });
  await assert.rejects(
    () => router.execForBot('bot-b', 'hostname'),
    err => err.code === BOX_PROVIDER_CODES.BOX_UNAVAILABLE && /remote-box/.test(err.message) && /disabled/.test(err.message),
  );
  await assert.rejects(
    () => router.requestDesktopForBot('bot-b'),
    err => err.code === BOX_PROVIDER_CODES.BOX_UNAVAILABLE && /remote-box/.test(err.message),
  );
  // bot-a on local-box is unaffected
  assert.equal((await router.execForBot('bot-a', 'hostname')).stdout.trim(), 'box-local-machine');

  // 8. Remove remote-box -> bot-b still fails with E_BOX_UNAVAILABLE
  await registry.remove('remote-box');
  await assert.rejects(
    () => router.execForBot('bot-b', 'hostname'),
    err => err.code === BOX_PROVIDER_CODES.BOX_UNAVAILABLE && /remote-box/.test(err.message),
  );
});

test('createRunnerForSession wires per-bot remoteBox, no-box desktop disablement, and unavailable box guard', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rokbot-runner-multibox-'));
  const agentsDir = join(dataDir, 'host-data', 'agents');
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const registry = await loadBoxRegistry(dataDir, { agentsRootDir: agentsDir });
  await registry.add({
    id: 'local-1',
    name: 'Local One',
    kind: 'local',
    isDefault: true,
    endpoint: { host: '127.0.0.1', execPort: 1337 },
  });
  await registry.add({
    id: 'remote-disabled',
    name: 'Offline Remote',
    kind: 'remote',
    enabled: false,
    endpoint: { url: 'https://offline.example.test:18443', token: REMOTE_GW_TOKEN },
  });
  await registry.setBotBinding('bot-box', 'local-1');
  await registry.setBotBinding('bot-none', 'none');
  await registry.setBotBinding('bot-offline', 'remote-disabled');

  const router = createBotBoxRouter({ registry });

  const captured = [];
  class MockSessionRuntime { constructor() { this.tm = {}; } }
  class MockTranscriptManager {
    constructor() {
      this.sessions = new MockSessionRuntime();
      this.roster = { emit: () => {}, emitAgentUpdate: async () => {} };
      this.sessionStore = { getAgentDir: id => join(agentsDir, id) };
    }
  }
  const fakeLibrary = {
    getHostFlowRecoveryBindings: () => ({ SendPipeline: class {}, TurnExecutionRegistry: class {} }),
    getHostExecutionRecoveryBindings: () => ({ TranscriptManager: MockTranscriptManager }),
    getHostSessionRecoveryBindings: () => ({ SessionRuntime: MockSessionRuntime }),
    getHostKernelRecoveryBindings: () => ({}),
    getPromptToolsRecoveryBindings: () => ({ defaultSandRunnerGates: () => ({}) }),
    ConversationStateStructure: class {},
    MemoryFolderView: class {},
    SandAgentRunner: class FakeRunner { constructor(opts) { captured.push(opts); } },
  };
  installLocalHarnessBridge(fakeLibrary, { extensions: () => undefined });

  const reg = new MockTranscriptManager().ensureRunnerRegistry({
    extensions: id => (id === 'box-router' ? router : undefined),
  });
  reg.getRunner({ id: 'bot-box', db: { isOpen: true }, agentStore: {} });
  reg.getRunner({ id: 'bot-none', db: { isOpen: true }, agentStore: {} });
  reg.getRunner({ id: 'bot-offline', db: { isOpen: true }, agentStore: {} });

  assert.equal(captured.length, 3);

  // bot-box: has desktop & available
  assert.equal(captured[0].remoteBoxHasDesktop, true);
  assert.equal(captured[0].getRemoteBoxAvailable(), true);
  assert.equal(captured[0].remoteBox.describe().boxId, 'local-1');

  // bot-none: desktop disabled, unavailable, and calling screenshot throws E_NO_BOX
  assert.equal(captured[1].remoteBoxHasDesktop, false);
  assert.equal(captured[1].getRemoteBoxAvailable(), false);
  await assert.rejects(() => captured[1].remoteBox.screenshot(), err => err.code === BOX_PROVIDER_CODES.NO_BOX);
  await assert.rejects(() => captured[1].remoteBox.ensureReady(), err => err.code === BOX_PROVIDER_CODES.NO_BOX);

  // bot-offline: desktop disabled, unavailable, calling ensureReady throws E_BOX_UNAVAILABLE
  assert.equal(captured[2].remoteBoxHasDesktop, false);
  assert.equal(captured[2].getRemoteBoxAvailable(), false);
  await assert.rejects(
    () => captured[2].remoteBox.ensureReady(),
    err => err.code === BOX_PROVIDER_CODES.BOX_UNAVAILABLE && /remote-disabled/.test(err.message),
  );

  // Verify remoteBoxDesktopOptions directly on no-box proxy
  const opts = remoteBoxDesktopOptions(captured[1].remoteBox, {});
  assert.equal(opts.remoteBoxHasDesktop, false);
  assert.equal(opts.getRemoteBoxAvailable(), false);
});

test('Self-Host HTTP Admin API supports multi-box CRUD, per-bot binding, exec/desktop routing, and zero secret leaks', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rokbot-selfhost-multibox-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const daemonA = createMockExecDaemon('http-local-box', { expectedToken: 'local' });
  const addrA = await listen(daemonA);
  t.after(() => close(daemonA));

  const daemonB = createMockExecDaemon('http-remote-box', { expectedToken: 'local' });
  const addrB = await listen(daemonB);
  t.after(() => close(daemonB));

  const gwB = createExecutionGateway({
    token: REMOTE_GW_TOKEN,
    boxHost: '127.0.0.1',
    boxToken: 'local',
    ports: { exec: addrB.port, windows: addrB.port, desktop: addrB.port, fork: addrB.port },
  });
  const gwBAddr = await gwB.start(0, '127.0.0.1');
  t.after(() => gwB.close());

  const selfHost = await createSelfHostServer({ dataDir, publicPort: 0, hostUrl: 'http://127.0.0.1:9' });
  const hostAddr = await selfHost.start(0, '127.0.0.1', 0);
  t.after(() => selfHost.close());
  const origin = `http://127.0.0.1:${hostAddr.port}`;

  // Admin bootstrap
  const setupKey = (await readFile(join(dataDir, 'setup-key'), 'utf8')).trim();
  const setupRes = await fetch(`${origin}/admin/api/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ setupKey, password: 'test-admin-password-1234' }),
  });
  assert.equal(setupRes.status, 200);
  const cookie = setupRes.headers.get('set-cookie').split(';')[0];

  const allHttpResponses = [];
  const adminCall = async (method, path, body) => {
    const res = await fetch(`${origin}${path}`, {
      method,
      headers: {
        cookie,
        'x-rokbot-csrf': '1',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    allHttpResponses.push({ method, path, status: res.status, text });
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  // Register local box + remote box (with ibp_ edgeCookie & ephemeral ibk_ apiKey)
  const addLocal = await adminCall('POST', '/admin/api/boxes', {
    id: 'local-box',
    name: 'MBP Local Box',
    kind: 'local',
    isDefault: true,
    endpoint: { host: '127.0.0.1', execPort: addrA.port, token: 'local' },
  });
  assert.equal(addLocal.status, 201);

  const addRemote = await adminCall('POST', '/admin/api/boxes', {
    id: 'remote-box',
    name: 'Cloud Remote Box',
    kind: 'remote',
    apiKey: TEST_API_KEY,
    endpoint: {
      url: `http://127.0.0.1:${gwBAddr.port}`,
      privateNetwork: true,
      token: REMOTE_GW_TOKEN,
      edgeCookie: REMOTE_EDGE_COOKIE,
    },
  });
  assert.equal(addRemote.status, 201);
  assert.equal(addRemote.body.hasToken, true);
  assert.equal(addRemote.body.hasEdgeCookie, true);

  // List boxes
  const listRes = await adminCall('GET', '/admin/api/boxes');
  assert.equal(listRes.status, 200);
  assert.equal(listRes.body.boxes.length, 2);

  // Bind bots
  assert.equal((await adminCall('PUT', '/admin/api/bots/bot-local/box', { executionBoxId: 'local-box' })).status, 200);
  assert.equal((await adminCall('PUT', '/admin/api/bots/bot-remote/box', { executionBoxId: 'remote-box' })).status, 200);
  assert.equal((await adminCall('PUT', '/admin/api/bots/bot-none/box', { executionBoxId: 'none' })).status, 200);

  // Run hostname on each bot via HTTP API
  const execLocal = await adminCall('POST', '/admin/api/bots/bot-local/box/exec', { command: 'hostname' });
  const execRemote = await adminCall('POST', '/admin/api/bots/bot-remote/box/exec', { command: 'hostname' });
  const execNone = await adminCall('POST', '/admin/api/bots/bot-none/box/exec', { command: 'hostname' });

  assert.equal(execLocal.status, 200);
  assert.equal(execLocal.body.stdout.trim(), 'http-local-box');
  assert.equal(execRemote.status, 200);
  assert.equal(execRemote.body.stdout.trim(), 'http-remote-box');
  assert.notEqual(execLocal.body.stdout.trim(), execRemote.body.stdout.trim());
  assert.equal(execNone.status, 200);
  assert.equal(execNone.body.mode, 'local-host');
  assert.equal(execNone.body.stdout.trim(), osHostname());

  // Request desktop on bot-none -> 400 E_NO_BOX
  const desktopNone = await adminCall('POST', '/admin/api/bots/bot-none/box/desktop', { capability: 'desktop screenshot' });
  assert.equal(desktopNone.status, 400);
  assert.equal(desktopNone.body.code, BOX_PROVIDER_CODES.NO_BOX);

  // Request desktop on bot-remote -> 200 desktopAvailable
  const desktopRemote = await adminCall('POST', '/admin/api/bots/bot-remote/box/desktop', {});
  assert.equal(desktopRemote.status, 200);
  assert.equal(desktopRemote.body.desktopAvailable, true);
  assert.equal(desktopRemote.body.boxId, 'remote-box');

  // The Bot computer address must name that Bot's own box. The core Host in this fixture is unreachable,
  // so getForeverBoxStatus cannot succeed here; the rewrite it feeds is covered by desktopUrlForBot above
  // and by the address asserted on this very route:
  assert.equal(desktopRemote.body.vncUrl, `http://127.0.0.1:${gwBAddr.port}/vnc/desktop/vnc.html`);

  // Delete remote-box -> bot-remote gets 503 E_BOX_UNAVAILABLE (never falls back to local-box)
  assert.equal((await adminCall('DELETE', '/admin/api/boxes/remote-box')).status, 200);
  const execAfterDelete = await adminCall('POST', '/admin/api/bots/bot-remote/box/exec', { command: 'hostname' });
  assert.equal(execAfterDelete.status, 503);
  assert.equal(execAfterDelete.body.code, BOX_PROVIDER_CODES.BOX_UNAVAILABLE);
  assert.match(execAfterDelete.body.error, /remote-box/);

  // Verify ZERO ibk_ / ibp_ / gateway token leaks across EVERY HTTP response
  for (const resp of allHttpResponses) {
    assert.equal(resp.text.includes('ibk_'), false, `ibk_ leaked in ${resp.method} ${resp.path}`);
    assert.equal(resp.text.includes('ibp_'), false, `ibp_ leaked in ${resp.method} ${resp.path}`);
    assert.equal(resp.text.includes(REMOTE_GW_TOKEN), false, `gateway token leaked in ${resp.method} ${resp.path}`);
  }

  // Verify ibk_ never touched disk
  const disk = await readAllDiskText(dataDir);
  assert.equal(disk.includes('ibk_'), false, 'ibk_ must never be written to disk');
});

test('custom pluggable provider backend executes commands through BotBoxRouter without changing Host flow', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rokbot-plugin-exec-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const kind = 'fly-machine-demo';
  registerBoxProviderKind(kind, ({ entry }) => ({
    id: () => entry.id,
    describe: () => ({ kind }),
    async status() { return { state: 'running' }; },
    async ensureRunning() { return { state: 'running', managed: kind }; },
    async exec(cmd) { return { exitCode: 0, stdout: `${entry.providerConfig.hostname}:${cmd}\n`, stderr: '' }; },
    async close() {},
  }));
  t.after(() => unregisterBoxProviderKind(kind));

  const registry = await loadBoxRegistry(dataDir);
  await registry.add({
    id: 'fly-tokyo',
    name: 'Fly Tokyo Box',
    kind,
    providerConfig: { hostname: 'fly-nrt-01' },
  });
  await registry.setBotBinding('bot-fly', 'fly-tokyo');

  const router = createBotBoxRouter({ registry });
  const out = await router.execForBot('bot-fly', 'hostname');
  assert.equal(out.exitCode, 0);
  assert.equal(out.mode, kind);
  assert.equal(out.boxId, 'fly-tokyo');
  assert.equal(out.stdout.trim(), 'fly-nrt-01:hostname');
});

test('desktopUrlForBot answers per Bot, so a Bot computer opens the desktop of the box it is bound to', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rokbot-multibox-desktop-'));
  const agentsDir = join(dataDir, 'host-data', 'agents');
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const registry = await loadBoxRegistry(dataDir, { agentsRootDir: agentsDir });
  await registry.add({
    id: 'local-box',
    name: 'Local Compose Box',
    kind: 'local',
    isDefault: true,
    endpoint: { host: 'box', execPort: 1337, vncPort: 6081, token: 'local' },
  });
  await registry.add({
    id: 'cloud-box',
    name: 'Cloud Box',
    kind: 'remote',
    endpoint: {
      url: 'https://18443-example.instabox.tech',
      privateNetwork: false,
      token: REMOTE_GW_TOKEN,
      edgeCookie: REMOTE_EDGE_COOKIE,
    },
  });
  await registry.setBotBinding('bot-cloud', 'cloud-box');
  await registry.setBotBinding('bot-none', 'none');

  const router = createBotBoxRouter({ registry, autoReload: false });

  // The deployment-wide desktop upstream would hand every Bot.
  const globalDesktop = 'http://box:6080/vnc.html';

  // A Bot on the remote box gets that box's gateway VNC path, not the local container.
  assert.equal(router.desktopUrlForBot('bot-cloud'), 'https://18443-example.instabox.tech/vnc/desktop/vnc.html');
  assert.notEqual(router.desktopUrlForBot('bot-cloud'), globalDesktop);

  // A Bot following the default box gets the local container's desktop.
  assert.equal(router.desktopUrlForBot('bot-default'), 'http://box:6081/vnc.html');

  // A Bot in no-box mode declines, so the caller keeps whatever it already had. An unknown Bot
  // follows the default box like any other, and an empty id declines too.
  assert.equal(router.desktopUrlForBot('bot-none'), null);
  assert.equal(router.desktopUrlForBot('bot-that-does-not-exist'), 'http://box:6081/vnc.html');
  assert.equal(router.desktopUrlForBot(''), null);
  assert.equal(router.desktopUrlForBot(undefined), null);

  // Nothing secret may travel on this address: the token and the edge cookie stay out of it.
  const url = router.desktopUrlForBot('bot-cloud');
  assert.equal(url.includes(REMOTE_GW_TOKEN), false);
  assert.equal(url.includes('ibp_'), false);
});
