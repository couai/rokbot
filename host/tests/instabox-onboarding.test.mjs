import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { BOX_PROVIDER_CODES } from '../runtime/box-provider.mjs';
import {
  INSTABOX_DEFAULT_SPEC,
  INSTABOX_EDGE_COOKIE_NAME,
  INSTABOX_HOST_DIRECT_GATEWAY_PORT,
  INSTABOX_MASKED_UNITS,
  INSTABOX_ROOTFS_TAR_EXCLUDES,
  INSTABOX_ROOTFS_TIGHT_DISK_KIB,
  InstaboxBoxProvider,
  packGatewayBundle,
  redact,
  renderContainerRuntimeRelocationSteps,
  renderGatewayEnv,
  renderHostDirectInstallScript,
  renderHostPreUnpackSlimSteps,
  renderRokbotBoxService,
  renderRokbotGatewayService,
  renderRokbotGuardNft,
  renderRokbotGuardService,
  renderRootSlimSteps,
} from '../runtime/instabox-provider.mjs';
import { ExecutionNode, loadExecutionNode } from '../server/execution-node.mjs';
import { createSelfHostServer } from '../server/index.mjs';
import { createExecutionGateway } from '../deploy/execution-gateway.mjs';

const TEST_API_KEY = 'ibk_unit_test_secret_0123456789abcdef';
const TEST_PORT_TOKEN = 'ibp_unit_test_port_token_0123456789abcd';
const TEST_ROTATED_TOKEN = 'ibp_unit_test_rotated_token_9876543210xy';
const TEST_MACHINE_ID = 'm_agrda62tqox64coygycjp3ibzi';

async function listenServer(server) {
  const sockets = new Set();
  server.on('connection', sock => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  });
  server._testSockets = sockets;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server.address();
}

async function closeServer(server) {
  for (const sock of server._testSockets ?? []) sock.destroy();
  server.closeAllConnections?.();
  if (server.listening) await new Promise(resolve => server.close(resolve));
}

async function mockInstaboxServer(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const call = {
        method: req.method,
        path: req.url,
        headers: req.headers,
        body: raw ? JSON.parse(raw) : undefined,
      };
      calls.push(call);
      const [status, payload] = handler(call, calls.length - 1) ?? [200, {}];
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(payload === undefined ? '' : JSON.stringify(payload));
    });
  });
  const addr = await listenServer(server);
  return {
    calls,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => closeServer(server),
  };
}

function makeProvider(baseUrl, overrides = {}) {
  return new InstaboxBoxProvider({
    apiKey: TEST_API_KEY,
    baseUrl,
    machineId: null,
    gatewayPort: INSTABOX_HOST_DIRECT_GATEWAY_PORT,
    allowDestroy: false,
    requestTimeoutMs: 5_000,
    readyTimeoutMs: 5_000,
    retries: 1,
    retryBaseMs: 1,
    retryMaxMs: 2,
    ...overrides,
  }, { sleep: async () => {} });
}

async function readAllFilesText(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  let combined = '';
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) combined += await readAllFilesText(full);
    else combined += await readFile(full, 'utf8').catch(() => '');
  }
  return combined;
}

// ---------------------------------------------------------------- template solidification

test('solidified host-direct template generates nft guard (port 22 never blocked), systemd units, masks, gateway env, and slim steps', async () => {
  const nft = renderRokbotGuardNft();
  assert.match(nft, /table inet rokbot_guard/);
  assert.match(nft, /iif lo accept/);
  assert.match(nft, /1337, 1338, 1339, 5900, 6080, 6081, 18443/);
  assert.match(nft, /14000-14256 drop/);
  assert.doesNotMatch(nft, /\b22\b\s*(,|})/);
  assert.throws(() => renderRokbotGuardNft({ gatewayPort: 22 }), /1024|22/);

  const boxUnit = renderRokbotBoxService();
  assert.match(boxUnit, /RootDirectory=\/srv\/rokbot-box\/rootfs/);
  assert.match(boxUnit, /MountAPIVFS=yes/);
  assert.match(boxUnit, /ExecStart=\/usr\/local\/bin\/start-sand-box/);

  const gwUnit = renderRokbotGatewayService();
  assert.match(gwUnit, /EnvironmentFile=\/etc\/rokbot-gateway\.env/);
  assert.match(gwUnit, /WorkingDirectory=\/srv\/rokbot-gateway/);

  const guardUnit = renderRokbotGuardService();
  assert.match(guardUnit, /nft -f \/etc\/rokbot-guard\.nft/);

  assert.deepEqual(INSTABOX_MASKED_UNITS, [
    'instabox-image.service',
    'containerd.service',
    'docker.service',
    'docker.socket',
  ]);

  const token = 'a'.repeat(43);
  const envText = renderGatewayEnv({ nodeToken: token });
  assert.match(envText, new RegExp(`ROKBOT_NODE_TOKEN=${token}`));
  assert.match(envText, /ROKBOT_BOX_HOST=127\.0\.0\.1/);
  assert.match(envText, /ROKBOT_BOX_TOKEN=local/);
  assert.match(envText, /ROKBOT_NODE_PORT=18443/);
  assert.match(envText, /ROKBOT_NODE_BIND=127\.0\.0\.1/);
  assert.match(envText, /ROKBOT_DESKTOP_PORT=6080/);
  assert.throws(() => renderGatewayEnv({ nodeToken: 'short' }), /ROKBOT_NODE_TOKEN/);

  const slim = renderRootSlimSteps();
  const nonComment = text => text.split('\n').filter(line => !line.trim().startsWith('#')).join('\n');
  assert.match(slim, /\/data\/containerd/);
  assert.match(slim, /chromium/);
  assert.doesNotMatch(nonComment(slim), /fstab|reboot|shutdown/i);

  const bundleB64 = await packGatewayBundle();
  assert.ok(bundleB64.length > 500);
  const script = renderHostDirectInstallScript({ slimRoot: true, gatewayBundleB64: bundleB64 });
  assert.match(script, /\/etc\/systemd\/system\/rokbot-box\.service/);
  assert.match(script, /\/etc\/systemd\/system\/rokbot-gateway\.service/);
  assert.match(script, /\/etc\/rokbot-guard\.nft/);
  assert.match(script, /instabox-image\.service/);
  assert.match(script, /chmod 600 "\$tmp_env"/);
  assert.doesNotMatch(nonComment(script), /fstab|reboot|shutdown/i);
  assert.doesNotMatch(script, new RegExp(token));
});

test('clean agent-browser install script slims host, relocates containerd/docker to /data, excludes bloat during tar unpack, populates /etc stubs, and passes bash -n', () => {
  const nonComment = text => text.split('\n').filter(line => !line.trim().startsWith('#')).join('\n');

  const preSlim = renderHostPreUnpackSlimSteps();
  assert.match(preSlim, /\/opt\/rust/);
  assert.match(preSlim, /\/opt\/npm/);
  assert.match(preSlim, /chromium/);
  assert.match(preSlim, /libreoffice/);
  assert.match(preSlim, /openjdk/);
  assert.doesNotMatch(nonComment(preSlim), /\/data\/containerd|\/data\/docker|fstab|reboot|shutdown/i);

  const relocate = renderContainerRuntimeRelocationSteps();
  assert.match(relocate, /\/etc\/containerd\/config\.toml/);
  assert.match(relocate, /root = "\/data\/containerd"/);
  assert.match(relocate, /\/etc\/docker\/daemon\.json/);
  assert.match(relocate, /\/data\/docker/);
  assert.doesNotMatch(nonComment(relocate), /fstab|reboot|shutdown/i);

  const script = renderHostDirectInstallScript({ slimRoot: true });

  // Ordering invariant: pre-unpack host slim + /data runtime relocation MUST occur before docker pull & export
  const preSlimPos = script.indexOf('/opt/rust /opt/npm');
  const relocatePos = script.indexOf('root = "/data/containerd"');
  const pullPos = script.indexOf('sudo docker pull ');
  const exportPos = script.indexOf('sudo docker export "$cid"');
  assert.ok(preSlimPos > 0 && relocatePos > preSlimPos && pullPos > relocatePos && exportPos > pullPos,
    'pre-unpack slimming and /data runtime relocation must precede docker pull and export');

  // Tar excludes cover documented bloat while keeping /opt/google/chrome unless disk is below threshold
  for (const rel of INSTABOX_ROOTFS_TAR_EXCLUDES) {
    assert.ok(script.includes(`'--exclude=${rel}'`), `expected tar exclude for ${rel}`);
  }
  assert.ok(script.includes(`-lt ${INSTABOX_ROOTFS_TIGHT_DISK_KIB}`));
  assert.match(script, /tar_excludes\+=\(--exclude=opt\/google\)/);

  // Non-en/zh locales are pruned after unpack and 0-byte /etc stubs are populated from host
  assert.match(script, /find \/srv\/rokbot-box\/rootfs\.new\/usr\/share\/locale .*! -name 'en\*' ! -name 'zh\*'/);
  assert.match(script, /for netfile in hosts resolv\.conf hostname; do/);
  assert.match(script, /sudo install -m 644 "\/etc\/\$netfile" "\/srv\/rokbot-box\/rootfs\/etc\/\$netfile"/);

  // Valid bash syntax
  const check = spawnSync('bash', ['-n'], { input: script, encoding: 'utf8' });
  assert.equal(check.status, 0, `renderHostDirectInstallScript produced invalid bash: ${check.stderr}`);
});

test('onboard against a fresh template automatically enables post-unpack slimRoot cleanup', async t => {
  let capturedCmd = '';
  const api = await mockInstaboxServer(call => {
    if (call.method === 'GET' && call.path === '/v1/snapshots') {
      return [200, { snapshots: [] }];
    }
    if (call.method === 'POST' && call.path === '/v1/machines') {
      assert.equal(call.body.templateId, 'agent-browser');
      return [202, { id: 'op_tpl', machineId: TEST_MACHINE_ID, type: 'create', state: 'queued' }];
    }
    if (call.method === 'GET' && call.path === `/v1/machines/${TEST_MACHINE_ID}`) {
      return [200, { id: TEST_MACHINE_ID, name: 'fresh-tpl', state: 'running', desiredState: 'running', runtime: { ready: true } }];
    }
    if (call.method === 'POST' && call.path === `/v1/machines/${TEST_MACHINE_ID}/exec`) {
      capturedCmd = call.body?.cmd ?? '';
      return [200, { stdout: '{"ok":true,"gatewayPort":18443}\n', stderr: '', exitCode: 0, timedOut: false, truncated: false }];
    }
    if (call.method === 'GET' && call.path === `/v1/machines/${TEST_MACHINE_ID}/ports`) {
      return [200, { enabled: true, ports: [] }];
    }
    if (call.method === 'POST' && call.path === `/v1/machines/${TEST_MACHINE_ID}/ports`) {
      return [201, {
        id: 'pv_1',
        port: 18443,
        access: 'private',
        url: 'https://18443-fresh.instabox.tech',
        token: TEST_PORT_TOKEN,
      }];
    }
    return [404, {}];
  });
  t.after(() => api.close());

  const provider = makeProvider(api.baseUrl);
  const res = await provider.onboard({ name: 'fresh-tpl', installGatewayBundle: false, verifyHealth: false });
  assert.equal(res.source.kind, 'template');
  assert.match(capturedCmd, /sudo rm -rf \/data\/containerd \/data\/docker/);
});

// ---------------------------------------------------------------- snapshot selection & machine creation

test('selectTemplateOrSnapshot prefers ready box-native-root-v2-slim over v1, and skips pending snapshots', async t => {
  let v2Status = 'pending';
  const api = await mockInstaboxServer(call => {
    if (call.method === 'GET' && call.path === '/v1/snapshots') {
      return [200, {
        snapshots: [
          { id: 'sn_agrc2xwcdhawgzc5qsjnf6zu44', name: 'box-7891cb0', status: 'ready', defaultSpec: INSTABOX_DEFAULT_SPEC },
          { id: 'sn_agrddnmujxl3jwnywg553cjrma', name: 'box-native-root-v1', status: 'ready', defaultSpec: INSTABOX_DEFAULT_SPEC },
          { id: 'sn_agrdfxohs2z75ps6apqhxckvoi', name: 'box-native-root-v2-slim', status: v2Status, defaultSpec: INSTABOX_DEFAULT_SPEC },
        ],
      }];
    }
    return [404, {}];
  });
  t.after(() => api.close());

  const provider = makeProvider(api.baseUrl);
  const whenPending = await provider.selectTemplateOrSnapshot();
  assert.equal(whenPending.snapshotId, 'sn_agrddnmujxl3jwnywg553cjrma');
  assert.equal(whenPending.snapshotName, 'box-native-root-v1');

  v2Status = 'ready';
  const whenReady = await provider.selectTemplateOrSnapshot();
  assert.equal(whenReady.snapshotId, 'sn_agrdfxohs2z75ps6apqhxckvoi');
  assert.equal(whenReady.snapshotName, 'box-native-root-v2-slim');
});

test('createMachine sends exact Instabox spec fields and snapshotId/templateId with Idempotency-Key', async t => {
  const api = await mockInstaboxServer(call => {
    if (call.method === 'POST' && call.path === '/v1/machines') {
      return [202, {
        id: 'op_create_1',
        machineId: TEST_MACHINE_ID,
        type: 'create',
        state: 'queued',
      }];
    }
    return [404, {}];
  });
  t.after(() => api.close());

  const provider = makeProvider(api.baseUrl);
  const created = await provider.createMachine({
    name: 'RokBot-Cloud-1',
    snapshotId: 'sn_agrdfxohs2z75ps6apqhxckvoi',
    spec: { vcpus: 4, memMiB: 8192, rootDiskGiB: 16, persistentDiskGiB: 20 },
  });

  assert.equal(created.machineId, TEST_MACHINE_ID);
  assert.equal(provider.requireMachineId(), TEST_MACHINE_ID);
  assert.equal(api.calls.length, 1);
  const call = api.calls[0];
  assert.equal(call.method, 'POST');
  assert.equal(call.path, '/v1/machines');
  assert.ok(call.headers['idempotency-key']);
  assert.equal(call.headers['x-api-key'], TEST_API_KEY);
  assert.deepEqual(call.body, {
    name: 'rokbot-cloud-1',
    desiredState: 'running',
    snapshotId: 'sn_agrdfxohs2z75ps6apqhxckvoi',
    vcpus: 4,
    memMiB: 8192,
    rootDiskGiB: 16,
    persistentDiskGiB: 20,
  });

  await assert.rejects(
    () => provider.createMachine({ snapshotId: 'sn_a', templateId: 'agent-browser' }),
    error => error.code === BOX_PROVIDER_CODES.BAD_RESPONSE,
  );
});

// ---------------------------------------------------------------- private port publish & rotateToken

test('publishGatewayPort publishes port 18443 as access: private and supports rotateToken', async t => {
  let existingPorts = [];
  const api = await mockInstaboxServer(call => {
    if (call.method === 'GET' && call.path === `/v1/machines/${TEST_MACHINE_ID}/ports`) {
      return [200, { enabled: true, ports: existingPorts }];
    }
    if (call.method === 'POST' && call.path === `/v1/machines/${TEST_MACHINE_ID}/ports`) {
      const token = call.body.rotateToken ? TEST_ROTATED_TOKEN : TEST_PORT_TOKEN;
      return [call.body.rotateToken ? 200 : 201, {
        id: 'pv_1',
        machineId: TEST_MACHINE_ID,
        port: call.body.port,
        name: call.body.name,
        protocol: call.body.protocol,
        access: call.body.access,
        url: 'https://18443-agrda62tqox64coygycjp3ibzi.instabox.tech',
        token,
      }];
    }
    return [404, {}];
  });
  t.after(() => api.close());

  const provider = makeProvider(api.baseUrl, { machineId: TEST_MACHINE_ID });

  // 1. Fresh private port publication
  const first = await provider.publishGatewayPort({ id: TEST_MACHINE_ID });
  assert.equal(first.access, 'private');
  assert.equal(first.port, 18443);
  assert.equal(first.rotated, false);
  assert.equal(first.edgeCookie, `${INSTABOX_EDGE_COOKIE_NAME}=${TEST_PORT_TOKEN}`);
  const firstPost = api.calls.find(c => c.method === 'POST');
  assert.deepEqual(firstPost.body, {
    port: 18443,
    name: 'rokbot-gateway',
    protocol: 'http',
    access: 'private',
  });

  // 2. Already-published private port triggers rotateToken: true automatically so we get a valid ibp_ token
  existingPorts = [{
    id: 'pv_1',
    port: 18443,
    protocol: 'http',
    access: 'private',
    url: 'https://18443-agrda62tqox64coygycjp3ibzi.instabox.tech',
  }];
  const second = await provider.publishGatewayPort({ id: TEST_MACHINE_ID });
  assert.equal(second.rotated, true);
  assert.equal(second.edgeCookie, `${INSTABOX_EDGE_COOKIE_NAME}=${TEST_ROTATED_TOKEN}`);
  const secondPost = api.calls.filter(c => c.method === 'POST')[1];
  assert.equal(secondPost.body.access, 'private');
  assert.equal(secondPost.body.rotateToken, true);

  // 3. Explicit rotateGatewayPortToken skips GET and posts rotateToken: true directly
  const countBefore = api.calls.length;
  const third = await provider.rotateGatewayPortToken({ id: TEST_MACHINE_ID });
  assert.equal(third.rotated, true);
  assert.equal(third.edgeCookie, `${INSTABOX_EDGE_COOKIE_NAME}=${TEST_ROTATED_TOKEN}`);
  assert.equal(api.calls.length, countBefore + 1);
  assert.equal(api.calls.at(-1).method, 'POST');
  assert.equal(api.calls.at(-1).body.rotateToken, true);
});

// ---------------------------------------------------------------- full onboard + secret redaction + execution-node wiring

test('onboard creates machine, runs host-direct install via envs, publishes private port, wires edgeCookie to ExecutionNode, and never persists ibk_ or leaks secrets', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rokbot-instabox-onboard-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  // Start a mock edge + gateway endpoint that verifies BOTH edgeCookie and Bearer gateway token.
  let expectedNodeToken = null;
  const expectedEdgeCookie = `${INSTABOX_EDGE_COOKIE_NAME}=${TEST_PORT_TOKEN}`;
  const edgeServer = http.createServer((req, res) => {
    if (req.headers.cookie !== expectedEdgeCookie) {
      res.writeHead(401, { 'content-type': 'text/plain' });
      return res.end('This URL is private');
    }
    if (!expectedNodeToken || req.headers.authorization !== `Bearer ${expectedNodeToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unauthorized' }));
    }
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        protocol: 'rokbot-execution/v1',
        ready: true,
        services: { exec: true, windows: true, desktop: true, fork: true },
      }));
    }
    res.writeHead(404);
    res.end();
  });
  const edgeAddr = await listenServer(edgeServer);
  t.after(() => closeServer(edgeServer));
  const edgeUrl = `http://127.0.0.1:${edgeAddr.port}`;

  let machinePolls = 0;
  const api = await mockInstaboxServer(call => {
    if (call.method === 'GET' && call.path === '/v1/snapshots') {
      return [200, {
        snapshots: [{
          id: 'sn_agrdfxohs2z75ps6apqhxckvoi',
          name: 'box-native-root-v2-slim',
          status: 'ready',
          defaultSpec: INSTABOX_DEFAULT_SPEC,
        }],
      }];
    }
    if (call.method === 'POST' && call.path === '/v1/machines') {
      return [202, { id: 'op_1', machineId: TEST_MACHINE_ID, type: 'create', state: 'queued' }];
    }
    if (call.method === 'GET' && call.path === `/v1/machines/${TEST_MACHINE_ID}`) {
      machinePolls += 1;
      const ready = machinePolls >= 2;
      return [200, {
        id: TEST_MACHINE_ID,
        name: 'rokbot-instabox-demo',
        state: ready ? 'running' : 'creating',
        desiredState: 'running',
        runtime: { ready },
      }];
    }
    if (call.method === 'POST' && call.path === `/v1/machines/${TEST_MACHINE_ID}/exec`) {
      expectedNodeToken = call.body?.envs?.ROKBOT_NODE_TOKEN ?? null;
      // Verify the gateway token was NEVER embedded into the shell command text.
      assert.ok(expectedNodeToken && expectedNodeToken.length >= 32);
      assert.equal(call.body.cmd.includes(expectedNodeToken), false);
      assert.equal(call.body.cmd.includes(TEST_API_KEY), false);
      return [200, { stdout: '{"ok":true,"gatewayPort":18443}\n', stderr: '', exitCode: 0, timedOut: false, truncated: false }];
    }
    if (call.method === 'GET' && call.path === `/v1/machines/${TEST_MACHINE_ID}/ports`) {
      return [200, { enabled: true, ports: [] }];
    }
    if (call.method === 'POST' && call.path === `/v1/machines/${TEST_MACHINE_ID}/ports`) {
      assert.equal(call.body.port, 18443);
      assert.equal(call.body.access, 'private');
      return [201, {
        id: 'pv_1',
        machineId: TEST_MACHINE_ID,
        port: 18443,
        name: 'rokbot-gateway',
        protocol: 'http',
        access: 'private',
        url: edgeUrl,
        token: TEST_PORT_TOKEN,
      }];
    }
    return [500, { error: { message: `unexpected ${call.method} ${call.path}` } }];
  });
  t.after(() => api.close());

  const executionNode = await new ExecutionNode(dataDir).load();
  const provider = makeProvider(api.baseUrl);
  const result = await provider.onboard({
    executionNode,
    name: 'rokbot-instabox-demo',
    privateNetwork: true,
    installGatewayBundle: false,
  });

  // Assert returned summary is complete and contains zero plaintext secrets
  assert.equal(result.ok, true);
  assert.equal(result.created, true);
  assert.equal(result.machine.id, TEST_MACHINE_ID);
  assert.equal(result.machine.name, 'rokbot-instabox-demo');
  assert.equal(result.access, 'private');
  assert.equal(result.desktopReady, true);
  assert.equal(result.health.ok, true);
  assert.equal(result.execution.enabled, true);
  assert.equal(result.execution.hasToken, true);
  assert.equal(result.execution.hasEdgeCookie, true);

  const resultJson = JSON.stringify(result);
  assert.equal(resultJson.includes(TEST_API_KEY), false, 'API key must never appear in onboard result');
  assert.equal(resultJson.includes(TEST_PORT_TOKEN), false, 'ibp_ token must never appear in onboard result');
  assert.equal(resultJson.includes(expectedNodeToken), false, 'gateway token must never appear in onboard result');

  // Assert ExecutionNode storage has url + gateway token + edgeCookie, and NEVER the Instabox API key
  const stored = await loadExecutionNode(dataDir);
  assert.equal(stored.enabled, true);
  assert.equal(stored.url, edgeUrl);
  assert.equal(stored.token, expectedNodeToken);
  assert.equal(stored.edgeCookie, expectedEdgeCookie);

  const allDiskText = await readAllFilesText(dataDir);
  assert.equal(allDiskText.includes(TEST_API_KEY), false, 'Instabox API key must never be written to disk');
  assert.equal(allDiskText.includes('ibk_'), false, 'No ibk_ key may exist anywhere in dataDir');
});

test('errors during onboard or exec redact ibk_, ibp_, and generated gateway tokens', async t => {
  const api = await mockInstaboxServer(call => {
    if (call.method === 'GET' && call.path === `/v1/machines/${TEST_MACHINE_ID}`) {
      return [200, { id: TEST_MACHINE_ID, name: 'probe', state: 'running', desiredState: 'running', runtime: { ready: true } }];
    }
    if (call.method === 'POST' && call.path === `/v1/machines/${TEST_MACHINE_ID}/exec`) {
      const gwToken = call.body?.envs?.ROKBOT_NODE_TOKEN ?? '';
      return [200, {
        stdout: '',
        stderr: `boom ${TEST_API_KEY} ${TEST_PORT_TOKEN} ROKBOT_NODE_TOKEN=${gwToken} raw=${gwToken}`,
        exitCode: 1,
        timedOut: false,
        truncated: false,
      }];
    }
    return [404, {}];
  });
  t.after(() => api.close());

  const provider = makeProvider(api.baseUrl, { machineId: TEST_MACHINE_ID });
  await assert.rejects(
    () => provider.onboard({ machineId: TEST_MACHINE_ID, installGatewayBundle: false }),
    error => {
      assert.equal(error.code, BOX_PROVIDER_CODES.REMOTE_EXIT);
      assert.equal(error.message.includes('ibk_unit'), false);
      assert.equal(error.message.includes('ibp_unit'), false);
      assert.equal(error.message.includes(TEST_API_KEY), false);
      assert.equal(error.message.includes(TEST_PORT_TOKEN), false);
      assert.match(error.message, /ROKBOT_NODE_TOKEN=<redacted>/);
      assert.doesNotMatch(error.message, /raw=[A-Za-z0-9_-]{32,}/);
      return true;
    },
  );

  assert.equal(
    redact(`cookie __Host-instabox_port_auth=${TEST_PORT_TOKEN} ?_token=${TEST_PORT_TOKEN} ROKBOT_NODE_TOKEN=secret1234567890`),
    'cookie __Host-instabox_port_auth=<redacted> ?_token=<redacted> ROKBOT_NODE_TOKEN=<redacted>',
  );
});

// ---------------------------------------------------------------- Self-Host admin API + E2E screen pipeline

test('Self-Host POST /admin/api/execution/instabox onboards from empty config to /health ready:true and VNC RFB stream', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rokbot-selfhost-instabox-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  // 1. Mock box websockify serving noVNC HTML + RFB 003.008 WebSocket banner.
  const mockVnc = http.createServer((req, res) => {
    if (req.url.startsWith('/vnc.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<html><body>instabox-novnc-ready</body></html>');
    }
    res.writeHead(404);
    res.end();
  });
  mockVnc.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: binary\r\n\r\n`,
    );
    const payload = Buffer.from('RFB 003.008\n', 'utf8');
    socket.write(Buffer.concat([Buffer.from([0x82, payload.length]), payload]));
  });
  const vncAddr = await listenServer(mockVnc);
  t.after(() => closeServer(mockVnc));

  // 2. Simulated private Instabox edge forwarding to a dynamically started real ExecutionGateway.
  const expectedEdgeCookie = `${INSTABOX_EDGE_COOKIE_NAME}=${TEST_PORT_TOKEN}`;
  let gateway = null;
  let gwPort = 0;
  t.after(async () => { if (gateway) await gateway.close(); });

  const edge = http.createServer((req, res) => {
    if (req.headers.cookie !== expectedEdgeCookie) {
      res.writeHead(401, { 'content-type': 'text/plain' });
      return res.end('This URL is private');
    }
    const headers = { ...req.headers, host: `127.0.0.1:${gwPort}` };
    delete headers.cookie;
    const up = http.request({ host: '127.0.0.1', port: gwPort, path: req.url, method: req.method, headers }, upRes => {
      res.writeHead(upRes.statusCode, upRes.headers);
      upRes.pipe(res);
    });
    req.pipe(up);
  });
  edge.on('upgrade', (req, socket, head) => {
    if (req.headers.cookie !== expectedEdgeCookie) {
      return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    }
    const headers = { ...req.headers, host: `127.0.0.1:${gwPort}` };
    delete headers.cookie;
    const up = http.request({ host: '127.0.0.1', port: gwPort, path: req.url, method: 'GET', headers });
    up.on('upgrade', (upRes, upSock, upHead) => {
      let raw = `HTTP/1.1 ${upRes.statusCode} ${upRes.statusMessage}\r\n`;
      for (let i = 0; i < upRes.rawHeaders.length; i += 2) raw += `${upRes.rawHeaders[i]}: ${upRes.rawHeaders[i + 1]}\r\n`;
      socket.write(`${raw}\r\n`);
      if (upHead.length) socket.write(upHead);
      if (head.length) upSock.write(head);
      upSock.pipe(socket).pipe(upSock);
    });
    up.on('response', upRes => { upRes.resume(); socket.end(`HTTP/1.1 ${upRes.statusCode} Rejected\r\nConnection: close\r\n\r\n`); });
    up.end();
  });
  const edgeAddr = await listenServer(edge);
  t.after(() => closeServer(edge));
  const edgeUrl = `http://127.0.0.1:${edgeAddr.port}`;

  // 3. Mock Instabox control plane API.
  const api = await mockInstaboxServer(call => {
    if (call.method === 'GET' && call.path === '/v1/snapshots') {
      return [200, { snapshots: [{ id: 'sn_agrdfxohs2z75ps6apqhxckvoi', name: 'box-native-root-v2-slim', status: 'ready' }] }];
    }
    if (call.method === 'POST' && call.path === '/v1/machines') {
      return [202, { id: 'op_1', machineId: TEST_MACHINE_ID, type: 'create', state: 'queued' }];
    }
    if (call.method === 'GET' && call.path === `/v1/machines/${TEST_MACHINE_ID}`) {
      return [200, { id: TEST_MACHINE_ID, name: 'e2e-cloud-box', state: 'running', desiredState: 'running', runtime: { ready: true } }];
    }
    if (call.method === 'POST' && call.path === `/v1/machines/${TEST_MACHINE_ID}/exec`) {
      const nodeToken = call.body.envs.ROKBOT_NODE_TOKEN;
      gateway = createExecutionGateway({
        token: nodeToken,
        boxHost: '127.0.0.1',
        boxToken: 'local',
        ports: { exec: vncAddr.port, windows: vncAddr.port, desktop: vncAddr.port, fork: vncAddr.port },
      });
      // Synchronously queue start; poll in onboard's healthAttempts handles startup if needed.
      gateway.start(0, '127.0.0.1').then(addr => { gwPort = addr.port; });
      return [200, { stdout: '{"ok":true}\n', stderr: '', exitCode: 0, timedOut: false, truncated: false }];
    }
    if (call.method === 'GET' && call.path === `/v1/machines/${TEST_MACHINE_ID}/ports`) {
      return [200, { enabled: true, ports: [] }];
    }
    if (call.method === 'POST' && call.path === `/v1/machines/${TEST_MACHINE_ID}/ports`) {
      return [201, { id: 'pv_1', port: 18443, access: 'private', url: edgeUrl, token: TEST_PORT_TOKEN }];
    }
    return [404, {}];
  });
  t.after(() => api.close());

  // 4. Real Self-Host server starting with empty execution node config.
  const selfHost = await createSelfHostServer({
    dataDir,
    publicPort: 0,
    hostUrl: 'http://127.0.0.1:9',
    instaboxFactory: ({ env }) => ({
      provider: makeProvider(api.baseUrl, { apiKey: env.INSTABOX_API_KEY, machineId: env.INSTABOX_MACHINE_ID || null }),
      onboardOptions: { privateNetwork: true, installGatewayBundle: false, healthRetryDelayMs: 20, healthAttempts: 20 },
    }),
  });
  const hostAddr = await selfHost.start(0, '127.0.0.1', 0);
  t.after(() => selfHost.close());
  const origin = `http://127.0.0.1:${hostAddr.port}`;

  // Bootstrap admin session.
  const setupKey = (await readFile(join(dataDir, 'setup-key'), 'utf8')).trim();
  const setupRes = await fetch(`${origin}/admin/api/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ setupKey, password: 'test-admin-password-1234' }),
  });
  assert.equal(setupRes.status, 200);
  const adminCookie = setupRes.headers.get('set-cookie').split(';')[0];

  // Confirm execution node starts empty/disabled.
  const before = await (await fetch(`${origin}/admin/api/execution`, { headers: { cookie: adminCookie } })).json();
  assert.equal(before.enabled, false);
  assert.equal(before.hasToken, false);
  assert.equal(before.hasEdgeCookie, false);

  // Trigger one-click Instabox onboarding via admin HTTP API.
  const onboardRes = await fetch(`${origin}/admin/api/execution/instabox`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: adminCookie, 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ apiKey: TEST_API_KEY }),
  });
  assert.equal(onboardRes.status, 200);
  const onboardBody = await onboardRes.json();
  assert.equal(onboardBody.ok, true);
  assert.equal(onboardBody.machine.name, 'e2e-cloud-box');
  assert.equal(onboardBody.desktopReady, true);
  assert.equal(onboardBody.execution.enabled, true);
  assert.equal(onboardBody.execution.hasToken, true);
  assert.equal(onboardBody.execution.hasEdgeCookie, true);
  assert.equal(JSON.stringify(onboardBody).includes(TEST_API_KEY), false);
  assert.equal(JSON.stringify(onboardBody).includes(TEST_PORT_TOKEN), false);

  // Verify API key never touched disk.
  const disk = await readAllFilesText(dataDir);
  assert.equal(disk.includes(TEST_API_KEY), false);
  assert.equal(disk.includes('ibk_'), false);

  // Simulate supervisor applying execution-node.json -> execution-active.json, then verify VNC screen stream.
  await writeFile(join(dataDir, 'execution-active.json'), JSON.stringify({
    revision: selfHost.executionNode.store.value.revision,
    config: selfHost.executionNode.store.value.config,
  }));

  const device = await selfHost.auth.addDevice('Test Mac', 'macos', () => () => {});
  const rewritten = selfHost.tickets.rewrite({ vncUrl: 'http://127.0.0.1:6080/vnc.html?path=websockify' }, device.deviceId, origin);
  const pageRes = await fetch(rewritten.vncUrl);
  assert.equal(pageRes.status, 200);
  assert.match(await pageRes.text(), /instabox-novnc-ready/);

  const wsPath = new URL(rewritten.vncUrl).searchParams.get('path');
  const rfb = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: hostAddr.port,
      path: wsPath,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
        'Sec-WebSocket-Protocol': 'binary',
        Origin: origin,
      },
    });
    req.on('upgrade', (_res, sock, head) => {
      let buf = Buffer.from(head);
      const tryRead = () => {
        if (buf.length >= 2) {
          const len = buf[1] & 0x7f;
          if (buf.length >= 2 + len) {
            const text = buf.subarray(2, 2 + len).toString('utf8');
            sock.destroy();
            resolve(text);
          }
        }
      };
      tryRead();
      sock.on('data', chunk => { buf = Buffer.concat([buf, chunk]); tryRead(); });
    });
    req.on('response', res => reject(new Error(`Unexpected HTTP ${res.statusCode}`)));
    req.on('error', reject);
    req.end();
  });
  assert.equal(rfb, 'RFB 003.008\n');
});

test('execution.js admin UI exposes one-click Instabox onboarding form and clears API key after submit', async () => {
  const source = await readFile(new URL('../server/public/execution.js', import.meta.url), 'utf8');
  assert.match(source, /id="instabox-form"/);
  assert.match(source, /name="apiKey"[^>]*type="password"/);
  assert.match(source, /\/admin\/api\/execution\/instabox/);
  assert.match(source, /id="instabox-result"/);
  assert.match(source, /#instabox-machine/);
  assert.match(source, /#instabox-state/);
  assert.match(source, /#instabox-desktop/);
  assert.match(source, /instaboxForm\.elements\.apiKey\.value\s*=\s*''/);
});
