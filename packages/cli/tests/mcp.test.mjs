import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import {
  detectLocalMcpClients,
  installLocalMcpClient,
  MCP_TOOL_DEFINITIONS,
  runStdioBridge,
  uninstallLocalMcpClient,
} from '../src/mcp/manager.mjs';

test('install, detect, and uninstall all 8 MCP client tools in isolated home dir', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-mcp-'));
  const fakeEnv = {
    ...process.env,
    XDG_CONFIG_HOME: path.join(tmpHome, '.config'),
    CODEX_HOME: path.join(tmpHome, '.codex'),
  };
  try {
    fs.writeFileSync(
      path.join(tmpHome, '.claude.json'),
      JSON.stringify({ mcpServers: { keepme: { command: 'x' } } }),
      'utf8',
    );
    for (const def of MCP_TOOL_DEFINITIONS) {
      const res = installLocalMcpClient({
        toolId: def.id,
        mcpUrl: 'http://127.0.0.1:18990/mcp',
        token: 'rbk_mcp_cli',
        homeDir: tmpHome,
        env: fakeEnv,
      });
      assert.equal(res.ok, true);
      assert.equal(fs.existsSync(res.configPath), true);
    }

    const clients = detectLocalMcpClients(tmpHome, fakeEnv);
    assert.equal(clients.length, 8);
    assert.equal(clients.every((c) => c.installed), true);

    for (const def of MCP_TOOL_DEFINITIONS) {
      const rem = uninstallLocalMcpClient(def.id, tmpHome, fakeEnv);
      assert.equal(rem.removed, true);
    }

    const claudeAfter = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude.json'), 'utf8'));
    assert.ok(claudeAfter.mcpServers.keepme);
    assert.equal(claudeAfter.mcpServers.rokbot, undefined);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('runStdioBridge forwards JSON-RPC requests and preserves Mcp-Session-Id', async () => {
  const seenSessions = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      assert.equal(req.headers.authorization, 'Bearer rbk_mcp_bridge');
      seenSessions.push(req.headers['mcp-session-id'] || null);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (body.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-123' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }));
        return;
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'rokbot_bots_list' }] } }));
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    const input = new PassThrough();
    const output = new PassThrough();
    let outText = '';
    output.on('data', (c) => { outText += c.toString('utf8'); });

    const done = runStdioBridge({
      mcpUrl: `http://127.0.0.1:${port}/mcp`,
      token: 'rbk_mcp_bridge',
      input,
      output,
    });

    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
    input.end();

    await done;

    const lines = outText.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].result.protocolVersion, '2025-03-26');
    assert.equal(lines[1].result.tools[0].name, 'rokbot_bots_list');
    assert.deepEqual(seenSessions, [null, 'sess-123', 'sess-123']);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('runStdioBridge aborts a hung upstream request with bounded timeout so subsequent requests are not wedged', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let outText = '';
  output.on('data', (c) => { outText += c.toString('utf8'); });

  let callCount = 0;
  let seenSignalAborted = false;
  const fetchImpl = (_url, init) => {
    callCount += 1;
    if (callCount === 1) {
      return new Promise((_resolve, reject) => {
        assert.ok(init?.signal instanceof AbortSignal);
        init.signal.addEventListener('abort', () => {
          seenSignalAborted = true;
          reject(init.signal.reason || new Error('aborted'));
        }, { once: true });
      });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'application/json']]),
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: 2, result: { ok: true } }),
    });
  };

  const done = runStdioBridge({
    mcpUrl: 'http://127.0.0.1:18990/mcp',
    token: 'rbk_mcp_bridge',
    input,
    output,
    fetchImpl,
    requestTimeoutMs: 40,
  });

  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  input.end();

  await done;

  assert.equal(seenSignalAborted, true);
  assert.equal(callCount, 2);
  const lines = outText.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].id, 1);
  assert.equal(lines[0].error.code, -32000);
  assert.equal(lines[1].id, 2);
  assert.deepEqual(lines[1].result, { ok: true });
});
