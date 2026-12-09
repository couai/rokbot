import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createPluginHost, normalizeComputerBackend } from '../clients/desktop/plugins/plugin-host.mjs';
import { createNativeComputerPlugin } from '../clients/desktop/plugins/native-computer-plugin.mjs';
import { createCuaPlugin } from '../clients/desktop/plugins/cua/index.mjs';
import { createCodexPlugin } from '../clients/desktop/plugins/codex-plugin.mjs';
import { startNativeProvider } from '../clients/desktop/native-provider.mjs';

const turn = () => new Promise(resolve => setImmediate(resolve));

test('normalizeComputerBackend normalizes valid values and defaults invalid values to auto', () => {
  assert.equal(normalizeComputerBackend('cua'), 'cua');
  assert.equal(normalizeComputerBackend('  NATIVE '), 'native');
  assert.equal(normalizeComputerBackend('Both'), 'both');
  assert.equal(normalizeComputerBackend('auto'), 'auto');
  assert.equal(normalizeComputerBackend('invalid'), 'auto');
  assert.equal(normalizeComputerBackend(undefined), 'auto');
});

test('createPluginHost resolves computer-gui slot exclusivity for auto, cua, native, and both modes', async t => {
  const profile = await mkdtemp(path.join(tmpdir(), 'rokbot-plugin-host-slots-'));
  t.after(() => rm(profile, { recursive: true, force: true }));

  const prevEnv = process.env.ROKBOT_COMPUTER_BACKEND;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.ROKBOT_COMPUTER_BACKEND;
    else process.env.ROKBOT_COMPUTER_BACKEND = prevEnv;
  });
  delete process.env.ROKBOT_COMPUTER_BACKEND;

  let cuaAvailable = true;
  let cuaCloses = 0;
  let nativeCloses = 0;
  const calls = [];

  const cuaPlugin = createCuaPlugin({
    findDriver: async () => (cuaAvailable ? '/usr/local/bin/cua-driver' : undefined),
    checkPermissions: async () => false,
    createCua: async () => (cuaAvailable
      ? {
          executable: '/usr/local/bin/cua-driver',
          available: true,
          tools: [
            { name: 'cua_screenshot', description: 'Screenshot', inputSchema: { type: 'object' } },
            { name: 'cua_click', description: 'Click', inputSchema: { type: 'object' } },
            { name: 'shared_tool', description: 'Cua shared', inputSchema: { type: 'object' } },
          ],
          stop() {},
          close() { cuaCloses++; },
          async call(req) {
            calls.push(['cua', req.toolId]);
            return { status: 'done', outputJson: JSON.stringify({ via: 'cua' }) };
          },
        }
      : {
          executable: null,
          available: false,
          tools: [],
          stop() {},
          close() {},
          async call() { return { status: 'failed', error: 'missing' }; },
        }),
  });

  const nativePlugin = createNativeComputerPlugin({
    createNative: async () => ({
      tools: [
        { name: 'native_click', description: 'Native click', inputSchema: { type: 'object' } },
        { name: 'shared_tool', description: 'Native shared', inputSchema: { type: 'object' } },
      ],
      close() { nativeCloses++; },
      async call(req) {
        calls.push(['native', req.toolId]);
        return { status: 'done', outputJson: JSON.stringify({ via: 'native' }) };
      },
    }),
  });

  const host = createPluginHost({
    profile,
    root: profile,
    config: { server: 'https://fixture.invalid', token: 'tok', deviceId: 'dev-1' },
    platform: 'darwin',
    decideLocalUse: async () => ({ kind: 'allow' }),
    plugins: [nativePlugin, cuaPlugin],
  });
  t.after(() => host.close());

  // 1. Default auto mode: Cua (priority 100) wins over Native (priority 50).
  let snapshot = await host.reload();
  assert.equal(snapshot.computerBackendMode, 'auto');
  assert.equal(snapshot.activeBackend, 'cua');
  assert.deepEqual(host.computer.tools.map(tool => tool.name), ['cua_screenshot', 'cua_click', 'shared_tool']);
  assert.equal(host.getPlugin('cua-driver').available, true);
  assert.equal(host.getPlugin('native-computer').available, false);

  // Verify hints on Cua tools
  const screenshotTool = host.computer.tools.find(tool => tool.name === 'cua_screenshot');
  const clickTool = host.computer.tools.find(tool => tool.name === 'cua_click');
  assert.equal(screenshotTool.hints.pluginId, 'cua-driver');
  assert.equal(screenshotTool.hints.imagePolicy, 'high-res-ui');
  assert.equal(screenshotTool.hints.pruningPolicy, 'ephemeral-snapshot');
  assert.ok(screenshotTool.hints.permissionHelp.includes('Accessibility'));
  assert.equal(clickTool.hints.pruningPolicy, undefined);

  // 2. Auto fallback: when Cua has 0 tools, Native takes over and Cua is deactivated.
  cuaAvailable = false;
  snapshot = await host.reload();
  assert.equal(snapshot.activeBackend, 'native');
  assert.ok(cuaCloses >= 1);
  assert.deepEqual(host.computer.tools.map(tool => tool.name), ['native_click', 'shared_tool']);
  assert.equal(host.computer.tools[0].hints.pluginId, 'native-computer');
  assert.equal(host.computer.tools[0].hints.imagePolicy, 'high-res-ui');

  // 3. 'native' mode: even when Cua is available, only Native is active.
  cuaAvailable = true;
  process.env.ROKBOT_COMPUTER_BACKEND = 'native';
  snapshot = await host.reload();
  assert.equal(snapshot.computerBackendMode, 'native');
  assert.equal(snapshot.activeBackend, 'native');
  assert.deepEqual(host.computer.tools.map(tool => tool.name), ['native_click', 'shared_tool']);

  // 4. 'cua' mode: Native is closed and only Cua is active.
  process.env.ROKBOT_COMPUTER_BACKEND = 'cua';
  snapshot = await host.reload();
  assert.equal(snapshot.computerBackendMode, 'cua');
  assert.equal(snapshot.activeBackend, 'cua');
  assert.ok(nativeCloses >= 1);
  assert.deepEqual(host.computer.tools.map(tool => tool.name), ['cua_screenshot', 'cua_click', 'shared_tool']);

  // 5. 'both' mode: both run concurrently; duplicate tool name keeps higher priority owner (cua-driver).
  process.env.ROKBOT_COMPUTER_BACKEND = 'both';
  snapshot = await host.reload();
  assert.equal(snapshot.computerBackendMode, 'both');
  assert.equal(snapshot.activeBackend, 'both');
  assert.deepEqual(
    host.computer.tools.map(tool => tool.name),
    ['cua_screenshot', 'cua_click', 'shared_tool', 'native_click'],
  );

  await host.computer.call({ toolId: 'shared_tool' });
  await host.computer.call({ toolId: 'native_click' });
  assert.deepEqual(calls, [['cua', 'shared_tool'], ['native', 'native_click']]);
});

test('non-exclusive plugins coexist, honor platform/defaultEnabled, and persist enabled/config atomically', async t => {
  const profile = await mkdtemp(path.join(tmpdir(), 'rokbot-plugin-host-persist-'));
  t.after(() => rm(profile, { recursive: true, force: true }));

  const codexStops = [];
  const codexPlugin = createCodexPlugin({
    createCodex: async () => ({
      tools: [
        { name: 'codex_start', description: 'Start', inputSchema: { type: 'object' } },
      ],
      stop() { codexStops.push('stopped'); },
      close() {},
      async call(req) {
        return { status: 'done', outputJson: JSON.stringify({ tool: req.toolId }) };
      },
    }),
  });

  const extraConfigUpdates = [];
  const factoryPlugin = ctx => ({
    id: 'custom-agent',
    name: 'Custom Agent',
    description: 'Factory plugin',
    icon: 'spark',
    iconDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
    category: 'development',
    version: '1.2.3',
    experimental: true,
    slot: 'coding-agent',
    priority: 80,
    defaultEnabled: false,
    platforms: ['darwin', 'linux'],
    settingsSchema: { type: 'object', properties: { model: { type: 'string' } } },
    start() {
      this._cfg = ctx.pluginConfig;
    },
    getTools() {
      return [{ name: 'custom_ping', description: 'Ping', inputSchema: { type: 'object' } }];
    },
    getStatus() {
      return { available: true, model: this._cfg?.model ?? 'default' };
    },
    updateConfig(nextConfig) {
      this._cfg = nextConfig;
      extraConfigUpdates.push(nextConfig);
    },
    async call() {
      return { status: 'done', outputJson: JSON.stringify({ model: this._cfg?.model ?? 'default' }) };
    },
    async handleCommand(command, args) {
      return { echoed: command, args, model: this._cfg?.model ?? 'default' };
    },
    close() {},
  });

  const winOnlyPlugin = {
    id: 'win-only',
    slot: null,
    platforms: ['win32'],
    getTools() { return [{ name: 'win_tool', inputSchema: { type: 'object' } }]; },
    async call() { return { status: 'done', outputJson: '{}' }; },
  };

  const host = createPluginHost({
    profile,
    root: profile,
    config: { server: 'https://fixture.invalid', token: 'tok', deviceId: 'dev-2' },
    platform: 'darwin',
    decideLocalUse: async () => ({ kind: 'allow' }),
    plugins: [codexPlugin, factoryPlugin, winOnlyPlugin],
  });

  await host.reload();

  // Experimental coding plugins (codex-legacy & custom-agent) default to disabled; win-only (win32) is unavailable.
  assert.equal(codexPlugin.defaultEnabled, false);
  assert.equal(host.getPlugin('codex-legacy').enabled, false);
  assert.equal(host.getPlugin('codex-legacy').icon, 'code');
  assert.equal(host.getPlugin('custom-agent').enabled, false);
  assert.equal(host.getPlugin('custom-agent').icon, 'spark');
  assert.equal(host.getPlugin('custom-agent').iconDataUrl, 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(host.getPlugin('custom-agent').category, 'development');
  assert.equal(host.getPlugin('custom-agent').version, '1.2.3');
  assert.equal(host.getPlugin('custom-agent').experimental, true);
  assert.equal(host.getPlugin('win-only').available, false);
  assert.deepEqual(host.computer.tools, []);

  await assert.rejects(() => host.handlePluginCommand('custom-agent', 'ping', {}), /disabled or inactive/i);

  // Enable codex-legacy & custom-agent and update config; both persist in plugins.json.
  await host.setPluginEnabled('codex-legacy', true);
  assert.deepEqual(host.computer.tools.map(tool => tool.name), ['codex_start']);
  assert.equal(host.computer.tools[0].hints.pluginId, 'codex-legacy');

  await host.setPluginEnabled('custom-agent', true);
  await host.updatePluginConfig('custom-agent', { model: 'gpt-5' });

  assert.deepEqual(host.computer.tools.map(tool => tool.name), ['custom_ping', 'codex_start']);
  assert.deepEqual(extraConfigUpdates, [{ model: 'gpt-5' }]);
  assert.deepEqual(await host.handlePluginCommand('custom-agent', 'check', { x: 1 }), {
    echoed: 'check',
    args: { x: 1 },
    model: 'gpt-5',
  });

  const pluginsFile = path.join(profile, 'local-exec', 'plugins.json');
  const saved = JSON.parse(await readFile(pluginsFile, 'utf8'));
  assert.deepEqual(saved, {
    version: 1,
    enabled: { 'codex-legacy': true, 'custom-agent': true },
    config: { 'custom-agent': { model: 'gpt-5' } },
  });
  if (process.platform !== 'win32') {
    const fileStat = await stat(pluginsFile);
    assert.equal(fileStat.mode & 0o777, 0o600);
  }

  host.computer.disconnected();
  assert.deepEqual(codexStops, ['stopped']);
  host.close();

  // Rehydrate a new PluginHost from the same profile and verify persisted state is restored.
  const host2 = createPluginHost({
    profile,
    root: profile,
    config: { server: 'https://fixture.invalid', token: 'tok', deviceId: 'dev-2' },
    platform: 'darwin',
    decideLocalUse: async () => ({ kind: 'allow' }),
    plugins: [codexPlugin, factoryPlugin],
  });
  t.after(() => host2.close());
  await host2.reload();
  assert.equal(host2.getPlugin('custom-agent').enabled, true);
  assert.deepEqual(host2.getPlugin('custom-agent').config, { model: 'gpt-5' });
  assert.equal(host2.getPluginStatus('custom-agent').model, 'gpt-5');
});

test('cua-plugin handles install action, permission updates, and open-permissions', async t => {
  const profile = await mkdtemp(path.join(tmpdir(), 'rokbot-cua-plugin-'));
  t.after(() => rm(profile, { recursive: true, force: true }));

  let installed = false;
  let callMode = 'needs_permission';
  let installCalls = 0;
  const openedPermissions = [];
  const emittedEvents = [];

  const cuaPlugin = createCuaPlugin({
    findDriver: async () => (installed ? '/opt/cua/cua-driver' : undefined),
    checkPermissions: async () => false,
    installDriver: async ({ onProgress }) => {
      installCalls++;
      onProgress({ stage: 'downloading' });
      onProgress({ stage: 'installing' });
      installed = true;
      return { ok: true };
    },
    openPermissions: async ({ target, platform }) => {
      openedPermissions.push({ target, platform });
      return { ok: true, target };
    },
    createCua: async () => (installed
      ? {
          executable: '/opt/cua/cua-driver',
          available: true,
          tools: [{ name: 'cua_get_window_state', description: 'State', inputSchema: { type: 'object' } }],
          stop() {},
          close() {},
          async call() {
            if (callMode === 'needs_permission') return { status: 'needs_permission' };
            return { status: 'done', outputJson: '{"ok":true}' };
          },
        }
      : {
          executable: null,
          available: false,
          tools: [],
          stop() {},
          close() {},
          async call() { return { status: 'failed', error: 'not installed' }; },
        }),
  });

  const nativePlugin = createNativeComputerPlugin({
    createNative: async () => ({
      tools: [{ name: 'native_screenshot', description: 'Snap', inputSchema: { type: 'object' } }],
      close() {},
      async call() { return { status: 'done', outputJson: '{}' }; },
    }),
  });

  const host = createPluginHost({
    profile,
    root: profile,
    config: { server: 'https://fixture.invalid', token: 'tok', deviceId: 'dev-3' },
    platform: 'darwin',
    decideLocalUse: async () => ({ kind: 'allow' }),
    plugins: [cuaPlugin, nativePlugin],
    onPluginEvent: evt => emittedEvents.push(evt),
  });
  t.after(() => host.close());

  await host.reload();
  assert.equal(host.getSnapshot().activeBackend, 'native');
  assert.equal(host.getPluginStatus('cua-driver').installed, false);

  // Single-flight install runs once and triggers reloadHost -> Cua takes over slot.
  const [statusA, statusB] = await Promise.all([
    host.runPluginAction('cua-driver', 'install'),
    host.runPluginAction('cua-driver', 'install'),
  ]);
  assert.equal(installCalls, 1);
  assert.equal(statusA.available, true);
  assert.equal(statusB.stage, 'ready');
  assert.equal(host.getSnapshot().activeBackend, 'cua');
  assert.equal(host.computer.tools[0].name, 'cua_get_window_state');

  // Permission error from call() updates needsPermission and emits status.changed.
  const permOutcome = await host.computer.call({ toolId: 'cua_get_window_state', conversationId: 'c1' });
  assert.equal(permOutcome.status, 'needs_permission');
  assert.equal(host.getPluginStatus('cua-driver').needsPermission, true);
  assert.ok(emittedEvents.some(e => e.pluginId === 'cua-driver' && e.event === 'status.changed' && e.data?.needsPermission === true));

  // Successful call clears needsPermission and emits status.changed.
  callMode = 'done';
  const doneOutcome = await host.computer.call({ toolId: 'cua_get_window_state', conversationId: 'c1' });
  assert.equal(doneOutcome.status, 'done');
  assert.equal(host.getPluginStatus('cua-driver').needsPermission, false);
  assert.ok(emittedEvents.some(e => e.pluginId === 'cua-driver' && e.event === 'status.changed' && e.data?.needsPermission === false));

  // open-permissions and reload actions forward cleanly.
  const permRes = await host.runPluginAction('cua-driver', 'open-permissions', { target: 'screenRecording' });
  assert.deepEqual(permRes, { ok: true, target: 'screenRecording' });
  assert.deepEqual(openedPermissions, [{ target: 'screenRecording', platform: 'darwin' }]);

  const reloaded = await host.runPluginAction('cua-driver', 'reload');
  assert.equal(reloaded.available, true);
});

test('startNativeProvider exchanges hello plugins, plugin_event, plugin_command_result, and refreshCatalog', async t => {
  const posted = [];
  let sseRes = null;

  const server = createServer(async (req, res) => {
    if (req.url?.startsWith('/desktop-capabilities/requests')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      sseRes = res;
      res.write('data: {"kind":"welcome","providerId":"prov-1"}\n\n');
      return;
    }
    if (req.url === '/desktop-capabilities/responses') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      posted.push(body);
      res.writeHead(204).end();
      return;
    }
    res.writeHead(404).end();
  });

  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  let emitFromPlugin = null;
  let dynamicTools = [{ name: 'alpha_tool', description: 'Alpha', inputSchema: { type: 'object' } }];

  const host = createPluginHost({
    platform: 'darwin',
    config: { server: baseUrl, token: 'tok', deviceId: 'dev-net' },
    plugins: [
      {
        id: 'alpha-plugin',
        name: 'Alpha Plugin',
        description: 'Test plugin',
        slot: 'coding-agent',
        priority: 50,
        actions: [{ id: 'sync', label: 'Sync' }],
        start(ctx) {
          emitFromPlugin = ctx.emitEvent;
        },
        getTools() {
          return dynamicTools;
        },
        getStatus() {
          return { available: true, count: dynamicTools.length };
        },
        async call() {
          return { status: 'done', outputJson: '{}' };
        },
        async handleCommand(command, args, { signal }) {
          if (command === 'fail') throw new Error('bad command');
          if (command === 'abortable') {
            return new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            });
          }
          return { command, args };
        },
      },
    ],
  });

  await host.reload();

  const provider = startNativeProvider({
    config: { server: baseUrl, token: 'tok' },
    computer: host.computer,
  });

  t.after(async () => {
    provider.close();
    sseRes?.end();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  const waitForFrame = async predicate => {
    for (let i = 0; i < 60; i++) {
      for (const batch of posted) {
        const match = batch.frames.find(predicate);
        if (match) return match;
      }
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    throw new Error('Timed out waiting for expected posted frame');
  };

  // 1. Initial hello includes plugins array
  const hello = await waitForFrame(frame => frame.kind === 'hello');
  assert.equal(hello.tools.length, 1);
  assert.equal(hello.plugins.length, 1);
  assert.equal(hello.plugins[0].id, 'alpha-plugin');
  assert.equal(hello.plugins[0].available, true);
  assert.deepEqual(hello.plugins[0].actions, [{ id: 'sync', label: 'Sync' }]);

  // 2. Plugin event emitted by plugin is forwarded as plugin_event
  emitFromPlugin('custom.tick', { step: 42 });
  const pluginEvt = await waitForFrame(frame => frame.kind === 'plugin_event');
  assert.equal(pluginEvt.pluginId, 'alpha-plugin');
  assert.equal(pluginEvt.event, 'custom.tick');
  assert.deepEqual(pluginEvt.data, { step: 42 });

  // 3. plugin_command -> plugin_command_result (success and error)
  sseRes.write(`data: ${JSON.stringify({
    kind: 'plugin_command',
    requestId: 'cmd-1',
    pluginId: 'alpha-plugin',
    command: 'ping',
    args: { hello: 'world' },
  })}\n\n`);
  const cmdOk = await waitForFrame(frame => frame.kind === 'plugin_command_result' && frame.requestId === 'cmd-1');
  assert.equal(cmdOk.ok, true);
  assert.deepEqual(cmdOk.data, { command: 'ping', args: { hello: 'world' } });

  sseRes.write(`data: ${JSON.stringify({
    kind: 'plugin_command',
    requestId: 'cmd-2',
    pluginId: 'alpha-plugin',
    command: 'fail',
    args: {},
  })}\n\n`);
  const cmdErr = await waitForFrame(frame => frame.kind === 'plugin_command_result' && frame.requestId === 'cmd-2');
  assert.equal(cmdErr.ok, false);
  assert.equal(cmdErr.error, 'bad command');

  // 4. cancel aborts an in-flight plugin_command
  sseRes.write(`data: ${JSON.stringify({
    kind: 'plugin_command',
    requestId: 'cmd-3',
    pluginId: 'alpha-plugin',
    command: 'abortable',
    args: {},
  })}\n\n`);
  await turn();
  sseRes.write(`data: ${JSON.stringify({ kind: 'cancel', requestId: 'cmd-3' })}\n\n`);
  const cmdAborted = await waitForFrame(frame => frame.kind === 'plugin_command_result' && frame.requestId === 'cmd-3');
  assert.equal(cmdAborted.ok, false);
  assert.match(cmdAborted.error, /aborted/i);

  // 5. refreshCatalog sends updated hello frame
  dynamicTools = [
    { name: 'alpha_tool', description: 'Alpha', inputSchema: { type: 'object' } },
    { name: 'beta_tool', description: 'Beta', inputSchema: { type: 'object' } },
  ];
  await host.reload();
  const refreshed = await provider.refreshCatalog();
  assert.equal(refreshed, true);
  const hello2 = await waitForFrame(frame => frame.kind === 'hello' && frame.tools.length === 2);
  assert.deepEqual(hello2.tools.map(tool => tool.name), ['alpha_tool', 'beta_tool']);
  assert.equal(hello2.plugins[0].status.count, 2);

  // 6. close unsubscribes from plugin events
  const beforeCloseCount = posted.length;
  provider.close();
  assert.equal(await provider.refreshCatalog(), false);
  emitFromPlugin('after.close', {});
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(posted.length, beforeCloseCount);
});

test('startNativeProvider falls back cleanly when an older Host rejects plugins or coding_* tools with HTTP 400', async t => {
  const attempts = [];
  let sseRes = null;

  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/desktop-capabilities/requests') {
      sseRes = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ kind: 'welcome', providerId: 'prov-old', machineId: 'mac-old' })}\n\n`);
      return;
    }
    if (req.method === 'POST' && req.url === '/desktop-capabilities/responses') {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        const hello = parsed.frames?.find(f => f.kind === 'hello');
        if (hello) {
          attempts.push(hello);
          if (hello.plugins !== undefined || hello.tools.some(tool => tool.name.startsWith('coding_') || tool.hints)) {
            res.writeHead(400).end('Invalid computer tool');
            return;
          }
          if (hello.tools.some(tool => tool.name.startsWith('cua_'))) {
            res.writeHead(400).end('Legacy pre-CUA Host');
            return;
          }
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
      });
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    sseRes?.destroy();
    server.closeAllConnections?.();
    server.close();
  });

  const provider = startNativeProvider({
    config: { server: baseUrl, token: 'tok' },
    computer: {
      tools: [
        { name: 'coding_start', description: 'Coding', inputSchema: { type: 'object' }, hints: { pluginId: 'coding-agents' } },
        { name: 'cua_click', description: 'CUA', inputSchema: { type: 'object' }, hints: { pluginId: 'cua-driver' } },
        { name: 'computer_screenshot', description: 'Native', inputSchema: { type: 'object' }, hints: { pluginId: 'native-computer' } },
      ],
      getPlugins: () => [{ id: 'coding-agents', name: 'Coding', description: '', slot: 'coding-agent', enabled: true, available: true, status: {} }],
      async call() { return { status: 'done', outputJson: '{}' }; },
      close() {},
    },
  });
  t.after(() => provider.close());

  const deadline = Date.now() + 2000;
  while (attempts.length < 3 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 15));
  }

  assert.equal(attempts.length, 3);
  assert.ok(attempts[0].plugins);
  assert.deepEqual(attempts[1].tools.map(x => x.name), ['cua_click', 'computer_screenshot']);
  assert.equal(attempts[1].plugins, undefined);
  assert.deepEqual(attempts[2].tools.map(x => x.name), ['computer_screenshot']);
  assert.equal(attempts[2].tools[0].hints, undefined);
});


test('createPluginHost installs, discovers, namespaces (plg_*), serves UI assets, and uninstalls third-party plugins', async t => {
  const profile = await mkdtemp(path.join(tmpdir(), 'rokbot-ph-3p-'));
  t.after(() => rm(profile, { recursive: true, force: true }));

  const host = createPluginHost({
    profile,
    factories: [],
    onEvents: () => {},
  });
  await host.reload();
  t.after(() => host.close());

  const installed = await host.installPlugin({
    manifest: {
      id: 'quick-note',
      apiVersion: 1,
      version: '1.0.0',
      name: { zh: '随手记', en: 'Quick Note' },
      description: 'Store notes',
      entry: 'index.mjs',
      category: 'productivity',
      ui: { entry: 'ui/index.html' },
    },
    files: [
      {
        path: 'index.mjs',
        encoding: 'utf8',
        content: `
          export default {
            tools: [{ name: 'add_note', description: 'Add note', inputSchema: { type: 'object', properties: {} } }],
            async call(req) { return { status: 'done', outputJson: JSON.stringify({ output: 'noted:' + req.toolId }) }; },
          };
        `,
      },
      { path: 'ui/index.html', encoding: 'utf8', content: '<div>Quick Note</div>' },
    ],
  });
  assert.equal(installed.ok, true);
  assert.ok(host.computer.tools.some(tool => tool.name === 'plg_quick_note_add_note'));

  const asset = await host.handlePluginCommand('__host__', 'plugin.ui.asset', {
    pluginId: 'quick-note',
    assetPath: '/',
  });
  assert.equal(Buffer.from(asset.contentBase64, 'base64').toString('utf8'), '<div>Quick Note</div>');

  const toolResult = await host.computer.call({ toolId: 'plg_quick_note_add_note', argsJson: '{}' });
  assert.ok(JSON.stringify(toolResult).includes('noted:add_note'));

  // Re-boot a second host on the same profile to verify persisted dynamic discovery
  const host2 = createPluginHost({ profile, factories: [], onEvents: () => {} });
  await host2.reload();
  t.after(() => host2.close());
  assert.ok(host2.getSnapshot().plugins.some(p => p.id === 'quick-note' && p.thirdParty === true));
  assert.ok(host2.computer.tools.some(tool => tool.name === 'plg_quick_note_add_note'));

  const uninstalled = await host2.handlePluginCommand('__host__', 'plugin.uninstall', { pluginId: 'quick-note' });
  assert.equal(uninstalled.ok, true);
  assert.equal(host2.computer.tools.some(tool => tool.name === 'plg_quick_note_add_note'), false);
});
