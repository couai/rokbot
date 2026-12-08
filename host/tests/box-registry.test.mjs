import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  BOX_PROVIDER_CODES,
  createBoxProvider,
  listBoxProviderKinds,
  registerBoxProviderKind,
  unregisterBoxProviderKind,
} from '../runtime/box-provider.mjs';
import { BoxRegistry, loadBoxRegistry } from '../runtime/box-registry.mjs';

const TEST_TOKEN_A = 'A'.repeat(40);
const TEST_TOKEN_B = 'B'.repeat(40);
const TEST_IBP_COOKIE = '__Host-instabox_port_auth=ibp_test_registry_secret_0123456789';
const TEST_IBK_KEY = 'ibk_test_registry_secret_0123456789abcdef';

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server.address();
}

async function close(server) {
  server.closeAllConnections?.();
  if (server.listening) await new Promise(resolve => server.close(resolve));
}

test('BoxRegistry registers, updates, defaults, removes multiple boxes and strictly redacts all secrets', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rokbot-box-registry-'));
  const agentsDir = join(dataDir, 'host-data', 'agents');
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const registry = await loadBoxRegistry(dataDir, { agentsRootDir: agentsDir });
  assert.deepEqual(registry.list(), []);

  // 1. Add local box (becomes default automatically because list was empty)
  const local = await registry.add({
    id: 'local-1',
    name: 'Local Docker Box',
    kind: 'local',
    endpoint: { host: '127.0.0.1', execPort: 19337, vncPort: 19081, token: 'local' },
  });
  assert.equal(local.id, 'local-1');
  assert.equal(local.kind, 'local');
  assert.equal(local.isDefault, true);
  assert.equal(local.hasToken, true);

  // 2. Add remote execution node with token + ibp_ edgeCookie
  const remote = await registry.add({
    id: 'remote-1',
    name: 'Remote EU Box',
    kind: 'remote',
    endpoint: {
      url: 'https://gw.example.test:18443',
      token: TEST_TOKEN_A,
      edgeCookie: TEST_IBP_COOKIE,
    },
  });
  assert.equal(remote.id, 'remote-1');
  assert.equal(remote.isDefault, false);
  assert.equal(remote.hasToken, true);
  assert.equal(remote.hasEdgeCookie, true);

  // 3. Add instabox entry with ephemeral memory-only apiKey
  const cloud = await registry.add({
    id: 'instabox-1',
    name: 'Instabox Cloud',
    kind: 'instabox',
    apiKey: TEST_IBK_KEY,
    endpoint: {
      url: 'https://18443-demo.instabox.tech',
      token: TEST_TOKEN_B,
      edgeCookie: TEST_IBP_COOKIE,
    },
    providerConfig: { machineId: 'm_agrda62tqox64coygycjp3ibzi', gatewayPort: 18443 },
  });
  assert.equal(cloud.id, 'instabox-1');
  assert.equal(cloud.hasEphemeralCredentials, true);

  // 4. Reject smuggling ibk_ API key into providerConfig
  await assert.rejects(
    () => registry.add({
      id: 'bad-ibk',
      name: 'Smuggled Key',
      kind: 'instabox',
      endpoint: { url: 'https://18443-bad.instabox.tech', token: TEST_TOKEN_A },
      providerConfig: { nested: { key: TEST_IBK_KEY } },
    }),
    err => err.code === BOX_PROVIDER_CODES.INVALID_CONFIG,
  );

  // 5. Verify list() and get() contain ZERO plaintext secrets
  const listed = registry.list();
  assert.equal(listed.length, 3);
  const serializedPublic = JSON.stringify({ listed, getRemote: registry.get('remote-1'), getCloud: registry.get('instabox-1') });
  assert.equal(serializedPublic.includes(TEST_TOKEN_A), false);
  assert.equal(serializedPublic.includes(TEST_TOKEN_B), false);
  assert.equal(serializedPublic.includes('ibp_'), false);
  assert.equal(serializedPublic.includes('ibk_'), false);

  // 6. Verify boxes.json on disk NEVER contains ibk_ API key
  const diskText = await readFile(join(dataDir, 'boxes.json'), 'utf8');
  assert.equal(diskText.includes('ibk_'), false, 'ibk_ key must never be persisted to boxes.json');

  // 7. Update preserves token & edgeCookie when omitted; clears when requested
  const updated = await registry.update('remote-1', { name: 'Remote EU Box Renamed' });
  assert.equal(updated.name, 'Remote EU Box Renamed');
  assert.equal(updated.hasToken, true);
  assert.equal(updated.hasEdgeCookie, true);
  assert.equal(registry.getInternalBox('remote-1').endpoint.token, TEST_TOKEN_A);
  assert.equal(registry.getInternalBox('remote-1').endpoint.edgeCookie, TEST_IBP_COOKIE);

  const cleared = await registry.update('remote-1', { clearEdgeCookie: true });
  assert.equal(cleared.hasEdgeCookie, false);
  assert.equal(registry.getInternalBox('remote-1').endpoint.edgeCookie, undefined);

  // 8. Switch default box
  await registry.setDefault('remote-1');
  assert.equal(registry.get('local-1').isDefault, false);
  assert.equal(registry.get('remote-1').isDefault, true);

  // 9. Remove box
  const removed = await registry.remove('instabox-1');
  assert.deepEqual(removed, { removed: true, id: 'instabox-1' });
  assert.equal(registry.get('instabox-1'), null);
});

test('BoxRegistry per-bot binding writes to bot directory, handles default/explicit/none, and never silently falls back', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rokbot-box-bindings-'));
  const agentsDir = join(dataDir, 'host-data', 'agents');
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const registry = await loadBoxRegistry(dataDir, { agentsRootDir: agentsDir });
  await registry.add({
    id: 'box-local',
    name: 'Local Box',
    kind: 'local',
    isDefault: true,
    endpoint: { host: '127.0.0.1', execPort: 1337 },
  });
  await registry.add({
    id: 'box-remote',
    name: 'Remote Box',
    kind: 'remote',
    endpoint: { url: 'https://remote.example.test:18443', token: TEST_TOKEN_A, edgeCookie: TEST_IBP_COOKIE },
  });

  // Default bot (unbound) resolves to default box
  const defaultRes = registry.resolveForBot('bot-default');
  assert.equal(defaultRes.mode, 'box');
  assert.equal(defaultRes.binding, 'default');
  assert.equal(defaultRes.box.id, 'box-local');

  // Bind bot-remote to box-remote -> stored inside <agentsDir>/bot-remote/box-settings.json
  await registry.setBotBinding('bot-remote', 'box-remote');
  const botSettings = JSON.parse(await readFile(join(agentsDir, 'bot-remote', 'box-settings.json'), 'utf8'));
  assert.equal(botSettings.executionBoxId, 'box-remote');

  const remoteRes = registry.resolveForBot('bot-remote');
  assert.equal(remoteRes.mode, 'box');
  assert.equal(remoteRes.binding, 'box-remote');
  assert.equal(remoteRes.box.id, 'box-remote');
  assert.equal(JSON.stringify(remoteRes).includes(TEST_TOKEN_A), false);
  assert.equal(JSON.stringify(remoteRes).includes('ibp_'), false);

  // Bind bot-none to 'none' -> MUST NOT fall back to default box
  await registry.setBotBinding('bot-none', 'none');
  const noneSettings = JSON.parse(await readFile(join(agentsDir, 'bot-none', 'box-settings.json'), 'utf8'));
  assert.equal(noneSettings.executionBoxId, 'none');

  const noneRes = registry.resolveForBot('bot-none');
  assert.equal(noneRes.mode, 'none');
  assert.equal(noneRes.binding, 'none');
  assert.equal(noneRes.box, null);
  assert.equal(noneRes.available, false);
  assert.equal(noneRes.code, BOX_PROVIDER_CODES.NO_BOX);

  // Disable box-remote -> bot-remote MUST fail with E_BOX_UNAVAILABLE naming box-remote, NOT fall back to box-local
  await registry.update('box-remote', { enabled: false });
  const disabledRes = registry.resolveForBot('bot-remote');
  assert.equal(disabledRes.mode, 'unavailable');
  assert.equal(disabledRes.available, false);
  assert.equal(disabledRes.code, BOX_PROVIDER_CODES.BOX_UNAVAILABLE);
  assert.match(disabledRes.reason, /box-remote/);
  assert.match(disabledRes.reason, /disabled/);
  // Meanwhile bot-default still works on box-local
  assert.equal(registry.resolveForBot('bot-default').box.id, 'box-local');

  // Remove box-remote -> bot-remote still refuses to fall back to box-local
  await registry.remove('box-remote');
  const missingRes = registry.resolveForBot('bot-remote');
  assert.equal(missingRes.mode, 'unavailable');
  assert.equal(missingRes.available, false);
  assert.equal(missingRes.code, BOX_PROVIDER_CODES.BOX_UNAVAILABLE);
  assert.match(missingRes.reason, /box-remote/);
});

test('BoxRegistry migrates legacy execution-node.json automatically when boxes.json is absent', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rokbot-box-migrate-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  await writeFile(join(dataDir, 'execution-node.json'), JSON.stringify({
    version: 1,
    revision: 'rev-legacy',
    config: {
      enabled: true,
      name: 'Legacy Node',
      url: 'https://legacy.example.test:8443',
      privateNetwork: false,
      token: TEST_TOKEN_A,
      edgeCookie: TEST_IBP_COOKIE,
    },
  }));

  const registry = await new BoxRegistry(dataDir).load();
  const list = registry.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'default-execution-node');
  assert.equal(list[0].name, 'Legacy Node');
  assert.equal(list[0].isDefault, true);
  assert.equal(list[0].hasToken, true);
  assert.equal(list[0].hasEdgeCookie, true);
  assert.equal(JSON.stringify(list).includes(TEST_TOKEN_A), false);
  assert.equal(JSON.stringify(list).includes('ibp_'), false);
});

test('pluggable box provider kinds can be registered without modifying Host core', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rokbot-box-plugin-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const customKind = 'custom-cloud-test';
  registerBoxProviderKind(customKind, ({ entry }) => ({
    id: () => entry?.id ?? customKind,
    describe: () => ({ kind: customKind, region: entry?.providerConfig?.region ?? 'us-west' }),
    async status() { return { state: 'running', endpoint: null }; },
    async ensureRunning() { return { state: 'running', managed: customKind }; },
    async exec(cmd) { return { exitCode: 0, stdout: `custom-cloud:${cmd}\n`, stderr: '' }; },
    async close() {},
  }));
  t.after(() => unregisterBoxProviderKind(customKind));

  assert.ok(listBoxProviderKinds().includes(customKind));

  // Backward-compatible createBoxProvider(env) automatically supports newly registered kinds
  const fromEnv = createBoxProvider({ ROKBOT_BOX_PROVIDER: customKind });
  assert.equal(fromEnv.describe().kind, customKind);

  // BoxRegistry accepts and health-checks the custom provider kind
  const registry = await loadBoxRegistry(dataDir);
  const added = await registry.add({
    id: 'cloud-west-1',
    name: 'Custom Cloud Box',
    kind: customKind,
    providerConfig: { region: 'ap-east-1' },
  });
  assert.equal(added.kind, customKind);

  const probe = await registry.test('cloud-west-1');
  assert.equal(probe.ok, true);
  assert.equal(probe.status, 'running');
});

test('BoxRegistry.test probes remote /health with Bearer token + edgeCookie', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rokbot-box-health-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const server = http.createServer((req, res) => {
    if (req.headers.cookie !== TEST_IBP_COOKIE || req.headers.authorization !== `Bearer ${TEST_TOKEN_A}`) {
      res.writeHead(401);
      return res.end('Unauthorized');
    }
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ protocol: 'rokbot-execution/v1', ready: true, services: { exec: true, desktop: true } }));
    }
    res.writeHead(404);
    res.end();
  });
  const addr = await listen(server);
  t.after(() => close(server));

  const registry = await loadBoxRegistry(dataDir);
  await registry.add({
    id: 'gw-1',
    name: 'GW Test',
    kind: 'remote',
    endpoint: {
      url: `http://127.0.0.1:${addr.port}`,
      privateNetwork: true,
      token: TEST_TOKEN_A,
      edgeCookie: TEST_IBP_COOKIE,
    },
  });

  const result = await registry.test('gw-1');
  assert.equal(result.ok, true);
  assert.equal(result.status, 'running');
  assert.equal(result.services.desktop, true);
  assert.equal(JSON.stringify(result).includes(TEST_TOKEN_A), false);
  assert.equal(JSON.stringify(result).includes('ibp_'), false);
});

test('BoxRegistry lists the built-in box of the deployment and lets it be the global default', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rokbot-box-registry-builtin-'));
  const agentsDir = join(dataDir, 'host-data', 'agents');
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  // A deployment with no ROKBOT_BOX_HOST / ROKBOT_EXECUTION_URL has no built-in box at all.
  const bare = await loadBoxRegistry(dataDir, { agentsRootDir: agentsDir, env: {} });
  assert.deepEqual(bare.list(), []);
  assert.equal(bare.builtinBox(), null);

  const withBuiltin = await loadBoxRegistry(dataDir, {
    agentsRootDir: agentsDir,
    env: { ROKBOT_BOX_HOST: 'box', ROKBOT_BOX_TOKEN: TEST_TOKEN_A },
  });
  const listed = withBuiltin.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, 'env-local-box');
  assert.equal(listed[0].kind, 'local');
  assert.equal(listed[0].builtin, true);
  assert.equal(listed[0].isDefault, true);
  assert.equal(JSON.stringify(listed).includes(TEST_TOKEN_A), false, 'built-in records are redacted too');
  assert.equal(withBuiltin.test === undefined, false);

  // A registered box flagged default takes over, and the built-in box stops claiming to be default.
  await withBuiltin.add({ id: 'cloud-1', name: 'Cloud', kind: 'remote', isDefault: true,
    endpoint: { url: 'https://gw.example.test:18443', token: TEST_TOKEN_B, privateNetwork: true } });
  const both = withBuiltin.list();
  assert.deepEqual(both.map(box => box.id), ['cloud-1', 'env-local-box']);
  assert.equal(both.find(box => box.id === 'cloud-1').isDefault, true);
  assert.equal(both.find(box => box.id === 'env-local-box').isDefault, false);

  // Setting the built-in box as default clears the registered flag, which is the resolver's fallback order.
  await withBuiltin.setDefault('env-local-box');
  assert.equal(withBuiltin.list().find(box => box.id === 'env-local-box').isDefault, true);
  assert.equal(withBuiltin.list().find(box => box.id === 'cloud-1').isDefault, false);
  assert.equal(withBuiltin.resolveForBot('any-bot').box.id, 'env-local-box');

  // Explicit bot binding to the built-in box works because it is a resolvable id.
  await withBuiltin.setBotBinding('bound-bot', 'env-local-box');
  assert.equal(withBuiltin.resolveForBot('bound-bot').box.id, 'env-local-box');
  assert.equal(withBuiltin.resolveForBot('bound-bot').binding, 'env-local-box');

  assert.equal(withBuiltin.get('env-local-box').builtin, true);
  assert.equal(withBuiltin.get('nope'), null);
});

test('an unprobed remote default never shadows the built-in box of an image deployment (#268)', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rokbot-box-268-'));
  const agentsDir = join(dataDir, 'host-data', 'agents');
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const env = { ROKBOT_BOX_BUILTIN: '1', ROKBOT_BOX_HOST: 'box', ROKBOT_BOX_TOKEN: TEST_TOKEN_A };
  let registry = await loadBoxRegistry(dataDir, { agentsRootDir: agentsDir, env });
  assert.equal(registry.builtinBox()?.id, 'env-local-box');

  // Configuring an execution node registers `default-execution-node` as the default. Nothing ever
  // answered at that endpoint, so it must not be trusted as the deployment's box.
  await registry.syncFromExecutionNode(
    { enabled: true, url: 'http://127.0.0.1:9', token: TEST_TOKEN_B, privateNetwork: true },
    { id: 'default-execution-node', kind: 'remote', isDefault: true },
  );
  await registry.setBotBinding('bot-bound-builtin', 'env-local-box');

  registry = await loadBoxRegistry(dataDir, { agentsRootDir: agentsDir, env });
  const entry = registry.list().find(box => box.id === 'default-execution-node');
  assert.equal(entry.isDefault, true);
  assert.notEqual(entry.status, 'unknown', 'registration records a real observation instead of leaving `unknown`');

  const defaultRes = registry.resolveForBot('bot-default');
  assert.equal(defaultRes.available, false);
  assert.equal(defaultRes.code, BOX_PROVIDER_CODES.BOX_UNAVAILABLE);
  assert.match(defaultRes.reason, /unreachable|unavailable/);

  // The Bot explicitly bound to the built-in box keeps all of its box tools.
  const boundRes = registry.resolveForBot('bot-bound-builtin');
  assert.equal(boundRes.mode, 'box');
  assert.equal(boundRes.box.id, 'env-local-box');
  assert.equal(boundRes.available, true);

  // A leftover process-wide ROKBOT_EXECUTION_URL must not re-identify the built-in box either.
  const withLeftoverUrl = await loadBoxRegistry(dataDir, {
    agentsRootDir: agentsDir,
    env: { ...env, ROKBOT_EXECUTION_URL: 'https://stale.example.test:18443' },
  });
  assert.equal(withLeftoverUrl.builtinBox()?.id, 'env-local-box');
  assert.equal(withLeftoverUrl.resolveForBot('bot-bound-builtin').mode, 'box');

  // A deployment that is not the image one keeps trusting a registered default, as before.
  const plain = await loadBoxRegistry(dataDir, { agentsRootDir: agentsDir, env: {} });
  assert.equal(plain.builtinBox(), null);
});

test('a healthy remote default still works and keeps its built-in fallback intact (#268 compatibility)', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rokbot-box-268-ok-'));
  const agentsDir = join(dataDir, 'host-data', 'agents');
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  // The probe blocks this process synchronously, so the fake box has to live in its own process:
  // an in-process server could not answer while this thread is waiting for it.
  const { spawn } = await import('node:child_process');
  const port = 18931;
  const box = spawn(process.execPath, ['-e', `
    require('node:http').createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ protocol: 'rokbot-execution/v1', ready: true }));
    }).listen(${port}, '127.0.0.1');
  `], { stdio: 'ignore' });
  t.after(() => box.kill());
  await new Promise(resolveWait => setTimeout(resolveWait, 600));

  const env = { ROKBOT_BOX_BUILTIN: '1', ROKBOT_BOX_HOST: 'box', ROKBOT_BOX_TOKEN: TEST_TOKEN_A };
  let registry = await loadBoxRegistry(dataDir, { agentsRootDir: agentsDir, env });
  await registry.syncFromExecutionNode(
    { enabled: true, url: `http://127.0.0.1:${port}`, token: TEST_TOKEN_B, privateNetwork: true },
    { id: 'default-execution-node', kind: 'remote', isDefault: true },
  );
  await registry.setBotBinding('bot-bound-builtin', 'env-local-box');

  registry = await loadBoxRegistry(dataDir, { agentsRootDir: agentsDir, env });
  const defaultRes = registry.resolveForBot('bot-default');
  assert.equal(defaultRes.mode, 'box');
  assert.equal(defaultRes.box.id, 'default-execution-node');
  assert.equal(registry.resolveForBot('bot-bound-builtin').box.id, 'env-local-box');
});
