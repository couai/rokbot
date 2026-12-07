import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { CuaProcess, findCuaDriver } from '../clients/desktop/plugins/cua/process.mjs';
import { CUA_APP, createCuaBridge, normalizeCuaToolName, normalizeMcpOutput } from '../clients/desktop/plugins/cua/bridge.mjs';
import { createPluginHost, normalizeComputerBackend } from '../clients/desktop/plugins/plugin-host.mjs';
import { createNativeComputerPlugin } from '../clients/desktop/plugins/native-computer-plugin.mjs';
import { createCuaPlugin } from '../clients/desktop/plugins/cua/index.mjs';
import { createCodexPlugin } from '../clients/desktop/plugins/codex-plugin.mjs';

const MOCK_MCP_SERVER_SCRIPT = `
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let at;
  while ((at = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, at).trim();
    buf = buf.slice(at + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock-cua', version: '1.0' } },
      }) + '\\n');
    } else if (msg.method === 'tools/list') {
      const cursor = msg.params?.cursor;
      if (!cursor) {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              { name: 'get_window_state', description: 'Inspect window', inputSchema: { type: 'object', properties: { pid: { type: 'number' } } } },
              { name: 'cua_click', description: 'Click element', inputSchema: { type: 'object', properties: { element_token: { type: 'string' } } } },
            ],
            nextCursor: 'page-2',
          },
        }) + '\\n');
      } else {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              { name: 'type-text', description: 'Type text', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
              { name: '123invalid', description: 'Invalid leading digit', inputSchema: { type: 'object' } },
            ],
          },
        }) + '\\n');
      }
    } else if (msg.method === 'tools/call') {
      const name = msg.params?.name;
      const args = msg.params?.arguments ?? {};
      if (name === 'get_window_state') {
        if (args.mode === 'permission-err') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { isError: true, content: [{ type: 'text', text: 'TCC Accessibility permission denied' }] },
          }) + '\\n');
        } else if (args.mode === 'slow') {
          setTimeout(() => {
            process.stdout.write(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { content: [{ type: 'text', text: 'late' }] },
            }) + '\\n');
          }, 5000).unref();
        } else {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [
                { type: 'text', text: JSON.stringify({ pid: process.pid, tree: [{ role: 'AXButton', token: 'el_1' }] }) },
                { type: 'image', data: 'data:image/png;base64,iVBORw0KGgo=', mimeType: 'image/png' },
              ],
            },
          }) + '\\n');
        }
      } else {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ called: name, args }) }] },
        }) + '\\n');
      }
    }
  }
});
`;

test('findCuaDriver checks ROKBOT_CUA_DRIVER_PATH, PATH, and OS-specific install paths', async () => {
  const custom = await findCuaDriver({
    env: { ROKBOT_CUA_DRIVER_PATH: '/custom/cua-driver' },
    platform: 'darwin',
    usableFn: async p => p === '/custom/cua-driver',
  });
  assert.equal(custom, '/custom/cua-driver');

  const missingCustom = await findCuaDriver({
    env: { ROKBOT_CUA_DRIVER_PATH: '/missing/cua-driver', PATH: '/opt/homebrew/bin' },
    platform: 'darwin',
    usableFn: async p => p === '/opt/homebrew/bin/cua-driver',
  });
  assert.equal(missingCustom, undefined);

  const macApp = await findCuaDriver({
    env: { PATH: '/usr/bin' },
    home: '/Users/tester',
    platform: 'darwin',
    usableFn: async p => p === '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
  });
  assert.equal(macApp, '/Applications/CuaDriver.app/Contents/MacOS/cua-driver');

  const winDefault = await findCuaDriver({
    env: { PATH: 'C:\\Windows\\System32', LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' },
    home: 'C:\\Users\\alice',
    platform: 'win32',
    usableFn: async p => p === path.win32.join('C:\\Users\\alice\\AppData\\Local', 'Programs', 'Cua', 'cua-driver', 'bin', 'cua-driver.exe'),
  });
  assert.equal(winDefault, 'C:\\Users\\alice\\AppData\\Local\\Programs\\Cua\\cua-driver\\bin\\cua-driver.exe');

  const linuxLocal = await findCuaDriver({
    env: { PATH: '/usr/bin' },
    home: '/home/bob',
    platform: 'linux',
    usableFn: async p => p === '/home/bob/.local/bin/cua-driver',
  });
  assert.equal(linuxLocal, '/home/bob/.local/bin/cua-driver');

  const none = await findCuaDriver({
    env: { PATH: '/usr/bin' },
    home: '/home/bob',
    platform: 'linux',
    usableFn: async () => false,
  });
  assert.equal(none, undefined);
});

test('normalizeCuaToolName and normalizeMcpOutput sanitize MCP schemas and base64 images', () => {
  assert.equal(normalizeCuaToolName('get_window_state'), 'cua_get_window_state');
  assert.equal(normalizeCuaToolName('cua_click'), 'cua_click');
  assert.equal(normalizeCuaToolName('type-text'), 'cua_type_text');
  assert.equal(normalizeCuaToolName('   '), null);
  assert.equal(normalizeCuaToolName('cua_'), null);

  const out = normalizeMcpOutput({
    content: [
      { type: 'text', text: 'ok' },
      { type: 'image', data: 'data:image/jpeg;base64,QUJDRA==', mimeType: 'image/png' },
      { type: 'image', data: 'WXYZ' },
    ],
  });
  assert.equal(out.isError, false);
  assert.deepEqual(out.content, [
    { type: 'text', text: 'ok' },
    { type: 'image', data: 'QUJDRA==', mimeType: 'image/jpeg' },
    { type: 'image', data: 'WXYZ', mimeType: 'image/png' },
  ]);
});

test('CuaProcess speaks MCP stdio JSON-RPC 2.0 with pagination and cancellation', async t => {
  const proc = new CuaProcess({
    executable: process.execPath,
    args: ['-e', MOCK_MCP_SERVER_SCRIPT],
  });
  t.after(() => proc.close());

  await proc.initialize();
  const tools = await proc.listTools();
  assert.equal(tools.length, 4);
  assert.deepEqual(tools.map(item => item.name), ['get_window_state', 'cua_click', 'type-text', '123invalid']);

  const res = await proc.callTool('get_window_state', { pid: 1 });
  assert.equal(res.content[1].type, 'image');

  const controller = new AbortController();
  const slowPromise = proc.callTool('get_window_state', { mode: 'slow' }, { signal: controller.signal });
  setTimeout(() => controller.abort(new Error('user aborted')), 20);
  await assert.rejects(slowPromise, /user aborted/);
});

test('createCuaBridge handles missing driver, tool discovery, approvals, permission errors, stop/respawn, and close', async t => {
  const missing = await createCuaBridge({ findExecutable: async () => undefined });
  assert.equal(missing.available, false);
  assert.deepEqual(missing.tools, []);

  let policy = 'ask';
  let spawned = 0;
  const bridge = await createCuaBridge({
    executable: process.execPath,
    enabled: () => true,
    decideLocalUse: async ({ authorization }) => {
      if (policy === 'ask' && authorization?.kind !== 'approval') return { kind: 'ask' };
      if (policy === 'deny') return { kind: 'deny' };
      return { kind: 'allow' };
    },
    processFactory: ({ onExit }) => {
      spawned += 1;
      return new CuaProcess({ executable: process.execPath, args: ['-e', MOCK_MCP_SERVER_SCRIPT], onExit });
    },
  });
  t.after(() => bridge.close());

  assert.equal(bridge.available, true);
  assert.equal(spawned, 1);
  // 123invalid normalizes to cua_123invalid which fails /^[a-z]/ after cua_
  assert.deepEqual(
    bridge.tools.map(tool => tool.name),
    ['cua_get_window_state', 'cua_click', 'cua_type_text'],
  );

  // Ask flow
  const askRes = await bridge.call({ conversationId: 'bot-1', toolId: 'cua_get_window_state', arguments: {} });
  assert.equal(askRes.status, 'ask');
  assert.deepEqual(askRes.app, CUA_APP);

  // Approved flow
  const okRes = await bridge.call({
    conversationId: 'bot-1',
    toolId: 'cua_get_window_state',
    authorizedApp: CUA_APP.bundleId,
    arguments: {},
  });
  assert.equal(okRes.status, 'done');
  const parsed = JSON.parse(okRes.outputJson);
  assert.equal(parsed.content[1].data, 'iVBORw0KGgo=');
  assert.equal(parsed.content[1].mimeType, 'image/png');

  // Tool name mapping back to raw `type-text`
  policy = 'allow';
  const typeRes = await bridge.call({
    conversationId: 'bot-1',
    toolId: 'cua_type_text',
    arguments: { text: 'hello' },
  });
  assert.equal(typeRes.status, 'done');
  assert.deepEqual(JSON.parse(JSON.parse(typeRes.outputJson).content[0].text), {
    called: 'type-text',
    args: { text: 'hello' },
  });

  // Permission error mapping
  const permRes = await bridge.call({
    conversationId: 'bot-1',
    toolId: 'cua_get_window_state',
    arguments: { mode: 'permission-err' },
  });
  assert.equal(permRes.status, 'needs_permission');

  // Stop closes child, next call respawns
  bridge.stop();
  const afterStop = await bridge.call({ conversationId: 'bot-1', toolId: 'cua_click', arguments: { element_token: 'el_1' } });
  assert.equal(afterStop.status, 'done');
  assert.equal(spawned, 2);

  // Denied flow
  policy = 'deny';
  const denied = await bridge.call({ conversationId: 'bot-1', toolId: 'cua_click', arguments: {} });
  assert.equal(denied.status, 'failed');

  // Close prevents further calls
  bridge.close();
  const afterClose = await bridge.call({ conversationId: 'bot-1', toolId: 'cua_click', arguments: {} });
  assert.equal(afterClose.status, 'failed');
});

test('PluginHost prefers CUA in auto mode, falls back to native, and handles explicit modes', async () => {
  assert.equal(normalizeComputerBackend(undefined), 'auto');
  assert.equal(normalizeComputerBackend(' CUA '), 'cua');
  assert.equal(normalizeComputerBackend('unknown'), 'auto');

  const mkProvider = (name, tools, events) => ({
    tools: tools.map(tool => ({ name: tool })),
    available: tools.length > 0,
    async call(req) { return { status: 'done', outputJson: JSON.stringify({ provider: name, toolId: req.toolId }) }; },
    stop() { events.push('stop'); },
    close() { events.push('close'); },
  });

  // Auto with CUA available: prefers CUA and never starts native
  let natCreated1 = false;
  const cuaEvents1 = [];
  const codexEvents1 = [];
  const hostAutoCua = createPluginHost({
    platform: 'darwin',
    backend: 'auto',
    plugins: [
      createNativeComputerPlugin({ createNative: async () => { natCreated1 = true; return mkProvider('native', ['computer_screenshot'], []); } }),
      createCuaPlugin({ createCua: async () => mkProvider('cua', ['cua_get_window_state'], cuaEvents1), findDriver: async () => '/bin/cua', checkPermissions: async () => false }),
      createCodexPlugin({ createCodex: async () => mkProvider('codex', ['codex_start'], codexEvents1) }),
    ],
  });
  await hostAutoCua.reload();
  assert.deepEqual(hostAutoCua.computer.tools.map(x => x.name), ['cua_get_window_state', 'codex_start']);
  assert.equal(natCreated1, false);
  assert.equal(hostAutoCua.getPlugin('native-computer').available, false);
  hostAutoCua.computer.disconnected();
  assert.ok(cuaEvents1.includes('stop'));
  assert.ok(codexEvents1.includes('stop'));
  hostAutoCua.close();

  // Auto without CUA tools: falls back to native
  const natEvents2 = [];
  const cuaEvents2 = [];
  const hostFallback = createPluginHost({
    platform: 'darwin',
    backend: 'auto',
    plugins: [
      createNativeComputerPlugin({ createNative: async () => mkProvider('native', ['computer_screenshot'], natEvents2) }),
      createCuaPlugin({ createCua: async () => mkProvider('cua', [], cuaEvents2), findDriver: async () => null }),
    ],
  });
  await hostFallback.reload();
  assert.deepEqual(hostFallback.computer.tools.map(x => x.name), ['computer_screenshot']);
  assert.ok(cuaEvents2.includes('close'));
  hostFallback.close();

  // Both mode keeps both
  const natEvents3 = [];
  const cuaEvents3 = [];
  const hostBoth = createPluginHost({
    platform: 'darwin',
    backend: 'both',
    plugins: [
      createNativeComputerPlugin({ createNative: async () => mkProvider('native', ['computer_screenshot'], natEvents3) }),
      createCuaPlugin({ createCua: async () => mkProvider('cua', ['cua_get_window_state'], cuaEvents3), findDriver: async () => '/bin/cua', checkPermissions: async () => false }),
    ],
  });
  await hostBoth.reload();
  assert.deepEqual(hostBoth.computer.tools.map(x => x.name), ['cua_get_window_state', 'computer_screenshot']);
  const unknown = await hostBoth.computer.call({ toolId: 'nonexistent' });
  assert.equal(unknown.status, 'failed');
  hostBoth.close();
});
