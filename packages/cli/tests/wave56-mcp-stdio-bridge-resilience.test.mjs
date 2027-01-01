import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { runStdioBridge } from '../src/mcp/manager.mjs';

test('runStdioBridge recovers from writeLine failures across parse, try, and catch paths without wedging subsequent lines', async () => {
  const input = new PassThrough();
  const written = [];
  let writeAttempt = 0;

  // First 3 writes throw synchronously (covering parse-error writeLine, try-path writeLine, and catch-path writeLine).
  const output = new EventEmitter();
  output.write = (chunk) => {
    writeAttempt += 1;
    if (writeAttempt <= 3) {
      throw Object.assign(new Error(`write failed #${writeAttempt}`), { code: 'EPIPE' });
    }
    written.push(chunk);
    return true;
  };

  let fetchCount = 0;
  const fetchImpl = async () => {
    fetchCount += 1;
    if (fetchCount === 1) {
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'application/json']]),
        text: async () => JSON.stringify({ jsonrpc: '2.0', id: 2, result: { ok: 'first-ok-write-throws' } }),
      };
    }
    if (fetchCount === 2) {
      throw new Error('upstream boom');
    }
    return {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'application/json']]),
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: 4, result: { ok: 'recovered' } }),
    };
  };

  const done = runStdioBridge({
    mcpUrl: 'http://127.0.0.1:18990/mcp',
    token: 'rbk_mcp_resilience',
    input,
    output,
    fetchImpl,
  });

  // 1. Parse error -> writeLine in parse catch throws
  input.write('{invalid-json\n');
  // 2. Valid request -> fetch succeeds, writeLine in try throws
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  // 3. Valid request -> fetch throws, writeLine in catch throws
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call' }) + '\n');
  // 4. Subsequent valid request -> writeLine succeeds, bridge is NOT wedged
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }) + '\n');
  input.end();

  await done;

  assert.equal(writeAttempt, 4);
  assert.equal(fetchCount, 3);
  assert.equal(written.length, 1);
  assert.deepEqual(JSON.parse(written[0]), {
    jsonrpc: '2.0',
    id: 4,
    result: { ok: 'recovered' },
  });
});

test('runStdioBridge absorbs async EPIPE stream errors and destroyed output streams cleanly', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let seenChunks = '';
  output.on('data', (chunk) => {
    seenChunks += chunk.toString('utf8');
  });

  let call = 0;
  const fetchImpl = async () => {
    call += 1;
    if (call === 1) {
      output.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    }
    if (call === 2) {
      output.destroy();
    }
    return {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'application/json']]),
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: call, result: { call } }),
    };
  };

  const done = runStdioBridge({
    mcpUrl: 'http://127.0.0.1:18990/mcp',
    token: 'rbk_mcp_epipe',
    input,
    output,
    fetchImpl,
  });

  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }) + '\n');
  input.end();

  await done;

  assert.equal(call, 3);
  const parsed = seenChunks
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].id, 1);
  // Error listener should be cleaned up after runStdioBridge settles
  assert.equal(output.listenerCount('error'), 0);
});

test('runStdioBridge survives unstringifiable error values and malformed fetch responses', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let outText = '';
  output.on('data', (chunk) => {
    outText += chunk.toString('utf8');
  });

  let call = 0;
  const fetchImpl = async () => {
    call += 1;
    if (call === 1) {
      throw {
        toString() {
          throw new Error('hostile toString');
        },
      };
    }
    if (call === 2) {
      return null;
    }
    return {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'application/json']]),
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: 3, result: { ok: true } }),
    };
  };

  const done = runStdioBridge({
    mcpUrl: 'http://127.0.0.1:18990/mcp',
    token: 'rbk_mcp_malformed',
    input,
    output,
    fetchImpl,
  });

  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'a' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'b' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'c' }) + '\n');
  input.end();

  await done;

  const lines = outText.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 3);
  assert.equal(lines[0].id, 1);
  assert.equal(lines[0].error.code, -32000);
  assert.equal(lines[0].error.message, 'Unknown error');
  assert.equal(lines[1].id, 2);
  assert.equal(lines[1].error.code, -32000);
  assert.equal(lines[2].id, 3);
  assert.deepEqual(lines[2].result, { ok: true });
});
