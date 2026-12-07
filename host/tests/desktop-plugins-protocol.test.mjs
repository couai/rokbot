import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { DesktopCapabilities } from '../server/desktop-capabilities.mjs';
import {
  clearToolHintsForPrefix,
  getToolHints,
  registerToolHints,
  resetToolHints,
  sanitizeToolHints,
} from '../runtime/tool-hints.mjs';
import { OMITTED_PAGE_STATE_NOTE, pruneHistoricalToolResults } from '../runtime/context-pruning.mjs';
import { isHighResUiToolName, optimizeMessageImages, resetImageCache } from '../runtime/image-context.mjs';
import { createNativeDesktop } from '../runtime/native-desktop.mjs';
import { decorateNativeMcp } from '../runtime/native-mcp.mjs';

function startCapabilitiesServer(t, { enabled = () => true } = {}) {
  const internalToken = 'internal-secret-token-0123456789abcdef';
  const capabilities = new DesktopCapabilities({
    authenticate: req => {
      const auth = req.headers.authorization;
      if (auth === 'Bearer dev-linux') return { id: 'dev-linux', platform: 'desktop' };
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
      if (!handled) res.writeHead(404).end();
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

function makePng(width, height, totalBytes = 64, fill = 0x11) {
  const size = Math.max(24, totalBytes);
  const buf = Buffer.alloc(size, fill);
  buf[0] = 0x89;
  buf[1] = 0x50;
  buf[2] = 0x4e;
  buf[3] = 0x47;
  buf[4] = 0x0d;
  buf[5] = 0x0a;
  buf[6] = 0x1a;
  buf[7] = 0x0a;
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

test('DesktopCapabilities accepts coding_* and plg_* tools, hints, and plugins in hello; rejects invalid names/ids', async t => {
  const { base, internalToken, capabilities } = await startCapabilitiesServer(t);
  const sse = await connectSse(`${base}/desktop-capabilities/requests?platform=darwin`, {
    authorization: 'Bearer dev-mac',
  });
  t.after(() => sse.controller.abort());
  const welcome = await sse.nextFrame();

  const postResponses = frames => fetch(`${base}/desktop-capabilities/responses`, {
    method: 'POST',
    headers: { authorization: 'Bearer dev-mac', 'content-type': 'application/json' },
    body: JSON.stringify({ providerId: welcome.providerId, frames }),
  });

  // Reject invalid tool name
  const badToolRes = await postResponses([{
    kind: 'hello',
    label: 'mac-ws',
    tools: [{ name: 'bad_prefix_tool', description: 'bad', inputSchema: { type: 'object' } }],
  }]);
  assert.equal(badToolRes.status, 400);

  // Reject invalid plugin id
  const badPluginRes = await postResponses([{
    kind: 'hello',
    label: 'mac-ws',
    tools: [{ name: 'plg_snap', description: 'snap', inputSchema: { type: 'object' } }],
    plugins: [{
      id: 'INVALID ID!',
      name: 'Bad Plugin',
      description: 'desc',
      slot: 'automation',
      enabled: true,
      available: true,
      status: { state: 'ready' },
    }],
  }]);
  assert.equal(badPluginRes.status, 400);

  // Reject > 192 tools
  const tooManyTools = Array.from({ length: 193 }, (_, i) => ({
    name: `plg_tool_${i}`,
    description: `t ${i}`,
    inputSchema: { type: 'object' },
  }));
  const tooManyRes = await postResponses([{ kind: 'hello', label: 'mac-ws', tools: tooManyTools }]);
  assert.equal(tooManyRes.status, 400);

  // Accept 120 tools (coding_* + plg_*) with hints and valid plugin descriptors, sanitizing hints
  const tools = [
    {
      name: 'coding_read_file',
      description: 'Read a file',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      hints: {
        pluginId: 'code-agent',
        pruningPolicy: 'keep',
        imagePolicy: 'default',
        permissionHelp: '  Enable workspace access.  ',
        disallowedField: 'should-be-stripped',
      },
    },
    {
      name: 'plg_ui_inspect',
      description: 'Inspect UI',
      inputSchema: { type: 'object', properties: {} },
      hints: {
        pluginId: 'ui-inspector',
        pruningPolicy: 'ephemeral-snapshot',
        imagePolicy: 'high-res-ui',
        unknownPolicy: 'ignored',
      },
    },
    ...Array.from({ length: 118 }, (_, i) => ({
      name: `plg_extra_${i}`,
      description: `Extra ${i}`,
      inputSchema: { type: 'object' },
    })),
  ];

  const plugins = [{
    id: 'ui-inspector',
    name: 'UI Inspector',
    description: 'Inspects desktop UI trees',
    slot: 'cua',
    enabled: true,
    available: true,
    status: { state: 'ready' },
    ui: { path: '/plugins/ui-inspector', title: 'Inspector' },
    actions: [{ id: 'refresh', label: 'Refresh' }],
    settingsSchema: { type: 'object', properties: { fps: { type: 'number' } } },
  }];

  const goodRes = await postResponses([{ kind: 'hello', label: 'Mac Studio', tools, plugins }]);
  assert.equal(goodRes.status, 200);

  const listed = capabilities.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].tools.length, 120);
  assert.deepEqual(listed[0].tools[0].hints, {
    pluginId: 'code-agent',
    pruningPolicy: 'keep',
    imagePolicy: 'default',
    permissionHelp: 'Enable workspace access.',
  });
  assert.deepEqual(listed[0].tools[1].hints, {
    pluginId: 'ui-inspector',
    pruningPolicy: 'ephemeral-snapshot',
    imagePolicy: 'high-res-ui',
  });
  assert.equal(listed[0].tools[2].hints, undefined);
  assert.deepEqual(listed[0].plugins, plugins);

  assert.deepEqual(capabilities.listPlugins(), [{
    machineId: 'mac-dev-mac',
    label: 'Mac Studio',
    platform: 'darwin',
    plugins,
  }]);

  // Verify /internal/desktop-capabilities/tools preserves hints and plugins
  const toolsResp = await fetch(`${base}/internal/desktop-capabilities/tools`, {
    method: 'POST',
    headers: { authorization: `Bearer ${internalToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(toolsResp.status, 200);
  const toolsJson = await toolsResp.json();
  assert.deepEqual(toolsJson.computers[0].tools[1].hints, {
    pluginId: 'ui-inspector',
    pruningPolicy: 'ephemeral-snapshot',
    imagePolicy: 'high-res-ui',
  });
  assert.deepEqual(toolsJson.computers[0].plugins, plugins);
});

test('DesktopCapabilities sendPluginCommand round-trip, error propagation, 404/409, and disconnect handling', async t => {
  const { base, capabilities } = await startCapabilitiesServer(t);
  const sse = await connectSse(`${base}/desktop-capabilities/requests?platform=linux`, {
    authorization: 'Bearer dev-linux',
  });
  t.after(() => sse.controller.abort());
  const welcome = await sse.nextFrame();

  const postResponses = frames => fetch(`${base}/desktop-capabilities/responses`, {
    method: 'POST',
    headers: { authorization: 'Bearer dev-linux', 'content-type': 'application/json' },
    body: JSON.stringify({ providerId: welcome.providerId, frames }),
  });

  await postResponses([{
    kind: 'hello',
    label: 'Linux Box',
    tools: [{ name: 'plg_ping', description: 'ping', inputSchema: { type: 'object' } }],
    plugins: [{
      id: 'demo-plugin',
      name: 'Demo',
      description: 'Demo plugin',
      slot: 'utility',
      enabled: true,
      available: true,
      status: { ready: true },
    }],
  }]);

  // Unknown plugin on populated machine rejects with 404
  await assert.rejects(
    () => capabilities.sendPluginCommand({ machineId: 'linux-dev-linux', pluginId: 'missing-plugin', command: 'run' }),
    err => err.status === 404,
  );

  // Unknown machine rejects with 409
  await assert.rejects(
    () => capabilities.sendPluginCommand({ machineId: 'linux-unknown', pluginId: 'demo-plugin', command: 'run' }),
    err => err.status === 409,
  );

  // 1) Successful round-trip
  const okPromise = capabilities.sendPluginCommand({
    machineId: 'linux-dev-linux',
    pluginId: 'demo-plugin',
    command: 'status',
    args: { verbose: true },
  });
  const cmdFrame1 = await sse.nextFrame();
  assert.equal(cmdFrame1.kind, 'plugin_command');
  assert.equal(cmdFrame1.pluginId, 'demo-plugin');
  assert.equal(cmdFrame1.command, 'status');
  assert.deepEqual(cmdFrame1.args, { verbose: true });

  const postOk = await postResponses([{
    kind: 'plugin_command_result',
    requestId: cmdFrame1.requestId,
    ok: true,
    data: { version: '1.2.3' },
  }]);
  assert.equal(postOk.status, 200);
  assert.deepEqual(await okPromise, { version: '1.2.3' });

  // 2) Error propagation
  const failPromise = capabilities.sendPluginCommand({
    machineId: 'linux-dev-linux',
    pluginId: 'demo-plugin',
    command: 'boom',
  });
  const failAssertion = assert.rejects(failPromise, /Plugin crashed cleanly/);
  const cmdFrame2 = await sse.nextFrame();
  await postResponses([{
    kind: 'plugin_command_result',
    requestId: cmdFrame2.requestId,
    ok: false,
    error: 'Plugin crashed cleanly',
  }]);
  await failAssertion;

  // 3) Disconnect rejects in-flight plugin commands and emits synthetic machine.disconnected event
  const events = [];
  const unsubscribe = capabilities.subscribePluginEvents(ev => events.push(ev));
  t.after(unsubscribe);

  const pendingPromise = capabilities.sendPluginCommand({
    machineId: 'linux-dev-linux',
    pluginId: 'demo-plugin',
    command: 'slow',
  });
  const pendingAssertion = assert.rejects(pendingPromise, /disconnected/i);
  await sse.nextFrame();

  sse.controller.abort();
  await pendingAssertion;

  const discEvent = events.find(e => e.event === 'machine.disconnected');
  assert.ok(discEvent);
  assert.equal(discEvent.machineId, 'linux-dev-linux');
  assert.equal(discEvent.label, 'Linux Box');
  assert.equal(discEvent.pluginId, '*');
});

test('DesktopCapabilities plugin_event pub/sub, filtering, and 200-entry ring buffer', async t => {
  const { base, capabilities } = await startCapabilitiesServer(t);
  const sse = await connectSse(`${base}/desktop-capabilities/requests?platform=linux`, {
    authorization: 'Bearer dev-linux',
  });
  t.after(() => sse.controller.abort());
  const welcome = await sse.nextFrame();

  const postResponses = frames => fetch(`${base}/desktop-capabilities/responses`, {
    method: 'POST',
    headers: { authorization: 'Bearer dev-linux', 'content-type': 'application/json' },
    body: JSON.stringify({ providerId: welcome.providerId, frames }),
  });

  await postResponses([{
    kind: 'hello',
    label: 'Linux Box',
    tools: [{ name: 'plg_watch', description: 'watch', inputSchema: { type: 'object' } }],
  }]);

  const received = [];
  const unsubscribe = capabilities.subscribePluginEvents(ev => received.push(ev));

  // Invalid pluginId rejected
  const badEvt = await postResponses([{
    kind: 'plugin_event',
    pluginId: 'BAD PLUGIN',
    event: 'started',
  }]);
  assert.equal(badEvt.status, 400);

  // Send 210 events across two plugins in batches of 30
  for (let i = 0; i < 210; i++) {
    const pluginId = i % 2 === 0 ? 'alpha-plugin' : 'beta-plugin';
    const res = await postResponses([{
      kind: 'plugin_event',
      pluginId,
      event: `tick_${i}`,
      data: { seq: i },
      ts: 1000 + i,
    }]);
    assert.equal(res.status, 200);
  }

  assert.equal(received.length, 210);
  unsubscribe();

  await postResponses([{
    kind: 'plugin_event',
    pluginId: 'alpha-plugin',
    event: 'after_unsub',
    data: { seq: 999 },
    ts: 2000,
  }]);
  assert.equal(received.length, 210, 'unsubscribe stops further notifications');

  const globalRecent = capabilities.recentPluginEvents({ limit: 250 });
  assert.equal(globalRecent.length, 200, 'global ring buffer capped at 200');
  assert.equal(globalRecent.at(-1).event, 'after_unsub');

  const alphaOnly = capabilities.recentPluginEvents({
    machineId: 'linux-dev-linux',
    pluginId: 'alpha-plugin',
    limit: 5,
  });
  assert.equal(alphaOnly.length, 5);
  assert.ok(alphaOnly.every(e => e.pluginId === 'alpha-plugin'));
  assert.equal(alphaOnly.at(-1).event, 'after_unsub');
});

test('tool-hints drives context pruning and high-res image compression for generic plg_* tools', async () => {
  resetToolHints();
  resetImageCache();

  assert.equal(sanitizeToolHints({ unknown: 1 }), undefined);
  registerToolHints('plg_custom_snapshot', { pruningPolicy: 'ephemeral-snapshot', imagePolicy: 'high-res-ui' });
  registerToolHints('plg_custom_keep', { pruningPolicy: 'keep', imagePolicy: 'default' });
  // Ensure `keep` overrides regex-matching names too
  registerToolHints('browser_snapshot', { pruningPolicy: 'keep' });

  // Prefix fallback check
  assert.equal(getToolHints('local_mac_0123456789ab-plg_custom_snapshot')?.pruningPolicy, 'ephemeral-snapshot');
  assert.equal(isHighResUiToolName('local_mac_0123456789ab-plg_custom_snapshot'), true);
  assert.equal(isHighResUiToolName('local_mac_0123456789ab-plg_custom_keep'), false);

  // 1) Context pruning uses hints for generic plg_* tool without hardcoded regex
  const messages = [];
  for (let i = 0; i < 6; i++) {
    messages.push({ role: 'user', content: `step ${i}` });
    messages.push({
      role: 'assistant',
      content: [{ type: 'tool-call', toolCallId: `p_${i}`, toolName: 'local_mac_0123456789ab-plg_custom_snapshot', args: {} }],
    });
    messages.push({
      role: 'tool',
      content: [{
        type: 'tool-result',
        toolCallId: `p_${i}`,
        toolName: 'local_mac_0123456789ab-plg_custom_snapshot',
        result: `PLG_SNAP_${i}_` + 'z'.repeat(1500),
      }],
    });
    messages.push({ role: 'assistant', content: [{ type: 'text', text: `ack ${i}` }] });
  }
  messages.push({ role: 'user', content: 'done' });

  const pruned = pruneHistoricalToolResults(messages);
  const results = pruned.filter(m => m.role === 'tool').map(m => m.content[0].result);
  assert.equal(results[0], OMITTED_PAGE_STATE_NOTE);
  assert.equal(results[1], OMITTED_PAGE_STATE_NOTE);
  assert.ok(results[2].startsWith('PLG_SNAP_2_'));

  // `keep` hint protects browser_snapshot from page-state eviction
  const keepMessages = [];
  for (let i = 0; i < 6; i++) {
    keepMessages.push({ role: 'user', content: `k ${i}` });
    keepMessages.push({
      role: 'tool',
      content: [{
        type: 'tool-result',
        toolCallId: `k_${i}`,
        toolName: 'browser_snapshot',
        result: `KEEP_${i}_` + 'y'.repeat(1500),
      }],
    });
    keepMessages.push({ role: 'assistant', content: [{ type: 'text', text: `ok ${i}` }] });
  }
  keepMessages.push({ role: 'user', content: 'next' });
  const keptOut = pruneHistoricalToolResults(keepMessages);
  assert.equal(keptOut, keepMessages);

  // 2) Image context uses high-res UI settings (1920px / 512KB / q90) for plg_* with imagePolicy: 'high-res-ui'
  const seenOpts = [];
  const bigPng = makePng(2560, 1440, 600 * 1024, 0x22);
  const imgMsgs = [
    { role: 'user', content: 'inspect screen' },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'local_mac_0123456789ab-plg_custom_snapshot', args: {} }] },
    {
      role: 'tool',
      content: [{
        type: 'tool-result',
        toolCallId: 'c1',
        toolName: 'local_mac_0123456789ab-plg_custom_snapshot',
        result: 'ok',
        experimental_content: [{ type: 'image', data: bigPng, mimeType: 'image/png' }],
      }],
    },
    { role: 'assistant', content: [{ type: 'text', text: 'saw it' }] },
    { role: 'user', content: 'continue' },
  ];
  await optimizeMessageImages(imgMsgs, {
    compressImage: async (_bytes, opts) => {
      seenOpts.push(opts);
      return {
        bytes: Buffer.from('compressed-hi-res'),
        mimeType: 'image/jpeg',
        origWidth: 2560,
        origHeight: 1440,
        width: 1920,
        height: 1080,
      };
    },
  });
  assert.equal(seenOpts.length, 1);
  assert.equal(seenOpts[0].maxDimension, 1920);
  assert.equal(seenOpts[0].jpegQuality, 90);
  assert.equal(seenOpts[0].maxImageBytes, 512 * 1024);

  clearToolHintsForPrefix('local_mac_');
  resetToolHints();
});

test('decorateNativeMcp registers tool hints in registry without exposing hints on MCP tool schemas', async () => {
  resetToolHints();
  const original = {
    getTools: async () => [],
    resolveToolTransport: async () => 'stdio',
    createStateExecutor: () => ({ execute: async () => ({ toJson: () => ({}) }) }),
    createExecutor: () => ({ execute: async () => ({}) }),
  };

  const decorated = await decorateNativeMcp(original, {
    library: {},
    permission: () => ({ directionEpoch: () => 1, completeScope: () => {} }),
    request: async () => ({
      computers: [{
        machineId: 'mac-dev-1',
        label: 'Test Mac',
        platform: 'darwin',
        tools: [{
          name: 'plg_tree',
          description: 'Read tree',
          inputSchema: { type: 'object' },
          hints: { pluginId: 'tree', pruningPolicy: 'ephemeral-snapshot' },
        }],
      }],
    }),
  });

  const tools = await decorated.getTools();
  assert.equal(tools.length, 1);
  assert.equal('hints' in tools[0], false);
  assert.equal(getToolHints(tools[0].name)?.pruningPolicy, 'ephemeral-snapshot');
  assert.equal(getToolHints('plg_tree')?.pluginId, 'tree');
  resetToolHints();
});

test('native-desktop surfaces outcome.permissionHelp on needs_permission and falls back when absent', async () => {
  const scope = { agentId: 'bot-1', toolCallId: 'call-1', directionEpoch: 1 };
  const permission = { directionEpoch: () => 1, completeScope: () => {} };

  const customDesktop = await createNativeDesktop({
    permission,
    request: async () => ({
      status: 'needs_permission',
      permissionHelp: '  Grant Screen Recording to MyPlugin Helper in System Settings.  ',
    }),
  });
  const customResult = await customDesktop.call({ scope, machineId: 'mac-1', toolId: 'plg_cap' });
  assert.equal(customResult.isError, true);
  assert.equal(customResult.content[0].text, 'Grant Screen Recording to MyPlugin Helper in System Settings.');

  const fallbackDesktop = await createNativeDesktop({
    permission,
    request: async () => ({ status: 'needs_permission', permissionHelp: '   ' }),
  });
  const fallbackResult = await fallbackDesktop.call({ scope, machineId: 'mac-1', toolId: 'plg_cap' });
  assert.equal(fallbackResult.isError, true);
  assert.match(fallbackResult.content[0].text, /Accessibility and Screen Recording/);
});
