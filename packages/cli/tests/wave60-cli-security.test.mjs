import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { renderDockerCompose, updateInstanceEnv } from '../src/lib/state.mjs';
import { writePrivateFile } from '../src/lib/util.mjs';
import { runStdioBridge } from '../src/mcp/manager.mjs';
import { probeTailcatLink } from '../src/tailcat/probe.mjs';

test('updateInstanceEnv validates env keys and rejects control characters / newlines in values', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w60-env-'));
  try {
    updateInstanceEnv(tmpHome, {
      HOST: '127.0.0.1',
      PORT: 18990,
      ROKBOT_PUBLIC_URL: 'http://127.0.0.1:18990',
    });
    assert.throws(
      () => updateInstanceEnv(tmpHome, { 'BAD-KEY': 'ok' }),
      /Invalid env key/,
    );
    assert.throws(
      () => updateInstanceEnv(tmpHome, { lowercase_key: 'ok' }),
      /Invalid env key/,
    );
    assert.throws(
      () => updateInstanceEnv(tmpHome, { 'FOO\nBAR': 'ok' }),
      /Invalid env key/,
    );
    assert.throws(
      () => updateInstanceEnv(tmpHome, { GOOD_KEY: 'line1\nINJECTED=1' }),
      /control characters or newlines/,
    );
    assert.throws(
      () => updateInstanceEnv(tmpHome, { GOOD_KEY: 'val\r\nINJECTED=1' }),
      /control characters or newlines/,
    );
    assert.throws(
      () => updateInstanceEnv(tmpHome, { GOOD_KEY: 'val\0null' }),
      /control characters or newlines/,
    );

    // Existing file remains untouched after rejected updates, and valid updates/deletes work
    updateInstanceEnv(tmpHome, { PORT: '19000', HOST: null, ROKBOT_PUBLIC_URL: undefined });
    const content = fs.readFileSync(path.join(tmpHome, '.env'), 'utf8');
    assert.equal(content, 'PORT=19000\nROKBOT_PUBLIC_URL=http://127.0.0.1:18990\n');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('renderDockerCompose rejects control chars across interpolated fields and YAML-quotes metacharacters cleanly', () => {
  for (const field of ['boxImage', 'hostImage', 'boxContainer', 'tz', 'publicUrl', 'tailcatPublicDir']) {
    assert.throws(
      () => renderDockerCompose({ [field]: 'valid\n    privileged: true' }),
      /控制字符/,
      `${field} should reject LF`,
    );
    assert.throws(
      () => renderDockerCompose({ [field]: 'valid\rvalue' }),
      /控制字符/,
      `${field} should reject CR`,
    );
    assert.throws(
      () => renderDockerCompose({ [field]: 'valid\0value' }),
      /控制字符/,
      `${field} should reject NUL`,
    );
  }
  assert.throws(() => renderDockerCompose({ port: '18990\nprivileged: true' }), /port/);

  const compose = renderDockerCompose({
    port: 18990,
    boxImage: 'ghcr.io/org/box:tag # comment',
    hostImage: 'ghcr.io/org/host:tag',
    boxContainer: 'box: "quoted"',
    tz: 'America/New_York # tz',
    publicUrl: 'http://127.0.0.1:18990/path with space',
  });
  assert.match(compose, /image:\s*"ghcr\.io\/org\/box:tag # comment"/);
  assert.match(compose, /image:\s*ghcr\.io\/org\/host:tag/);
  assert.match(compose, /container_name:\s*"box: \\"quoted\\""/);
  assert.match(compose, /TZ:\s*"America\/New_York # tz"/);
  assert.match(compose, /ROKBOT_PUBLIC_URL:\s*"http:\/\/127\.0\.0\.1:18990\/path with space"/);
  assert.match(compose, /ROKBOT_WEB_PUBLIC_URL:\s*"http:\/\/127\.0\.0\.1:18990\/path with space\/web\/"/);
});

test('writePrivateFile uses exclusive mode 0600 temp files and cleans up temp file on rename failure', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w60-priv-'));
  try {
    const okFile = path.join(tmpDir, 'secret.json');
    writePrivateFile(okFile, '{"secret":true}\n');
    assert.equal(fs.readFileSync(okFile, 'utf8'), '{"secret":true}\n');
    if (process.platform !== 'win32') {
      const mode = fs.statSync(okFile).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    // Target is a non-empty directory so renameSync fails -> temp file must be cleaned up
    const dirTarget = path.join(tmpDir, 'occupied-dir');
    fs.mkdirSync(dirTarget);
    fs.writeFileSync(path.join(dirTarget, 'keep.txt'), 'keep');
    assert.throws(() => writePrivateFile(dirTarget, 'overwrite-attempt'));

    const leftoverTemps = fs.readdirSync(tmpDir).filter((name) => name.includes('.tmp-'));
    assert.deepEqual(leftoverTemps, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('probeTailcatLink closes readline and escalates to SIGKILL when helper ignores SIGTERM', async () => {
  if (process.platform === 'win32') return;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w60-probe-'));
  const pidOut = path.join(tmpDir, 'helper.pid');
  const scriptPath = path.join(tmpDir, 'stub-helper.mjs');
  const binPath = path.join(tmpDir, 'rokbot-tailcat');

  fs.writeFileSync(
    scriptPath,
    `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(pidOut)}, String(process.pid));
process.on('SIGTERM', () => {
  // Intentionally ignore SIGTERM to verify SIGKILL escalation
});
process.stdin.on('data', () => {
  process.stdout.write(JSON.stringify({ error: 'simulated probe failure' }) + '\\n');
});
setInterval(() => {}, 60_000);
`,
  );
  fs.writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
  fs.chmodSync(binPath, 0o755);

  let helperPid = 0;
  try {
    await assert.rejects(
      () => probeTailcatLink({ binaryPath: binPath, link: 'tailcat://mock', timeoutMs: 2_000 }),
      /simulated probe failure/,
    );
    helperPid = Number(fs.readFileSync(pidOut, 'utf8').trim());
    assert.ok(Number.isInteger(helperPid) && helperPid > 0);

    // Wait up to 3s for SIGKILL escalation (~1s timer) to terminate the SIGTERM-ignoring helper
    const deadline = Date.now() + 3_000;
    let alive = true;
    while (Date.now() < deadline) {
      try {
        process.kill(helperPid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch {
        alive = false;
        break;
      }
    }
    assert.equal(alive, false, 'helper process should have been terminated by SIGKILL escalation');
  } finally {
    if (helperPid > 0) {
      try {
        process.kill(helperPid, 'SIGKILL');
      } catch {
        // already dead
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runStdioBridge streams SSE incrementally, reads bounded ReadableStream bodies, and rejects oversized responses', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const receivedLines = [];
  let outRemainder = '';
  output.on('data', (chunk) => {
    outRemainder += chunk.toString('utf8');
    let nl;
    while ((nl = outRemainder.indexOf('\n')) !== -1) {
      const line = outRemainder.slice(0, nl);
      outRemainder = outRemainder.slice(nl + 1);
      if (line) receivedLines.push(JSON.parse(line));
    }
  });

  const encoder = new TextEncoder();
  let call = 0;
  let sseController;
  let oversizedCancelled = false;

  const fetchImpl = async () => {
    call += 1;
    if (call === 1) {
      // Incremental SSE stream: first event arrives before stream closes
      const body = new ReadableStream({
        start(ctrl) {
          sseController = ctrl;
          ctrl.enqueue(encoder.encode('event: message\ndata: {"jsonrpc":"2.0","id":1,"partial":true}\n\n'));
        },
      });
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'text/event-stream']]),
        body,
      };
    }
    if (call === 2) {
      // Chunked UTF-8 JSON body split mid-character across chunks
      const fullBytes = encoder.encode(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { text: '你好世界' } }));
      const splitAt = fullBytes.indexOf(0xe4) + 1; // split inside multi-byte UTF-8 sequence
      const body = new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(fullBytes.subarray(0, splitAt));
          ctrl.enqueue(fullBytes.subarray(splitAt));
          ctrl.close();
        },
      });
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'application/json']]),
        body,
      };
    }
    // Oversized streaming response (> 1024 byte custom cap) must cancel reader & return -32000 error
    const body = new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(new Uint8Array(600).fill(65));
        ctrl.enqueue(new Uint8Array(600).fill(66));
      },
      cancel() {
        oversizedCancelled = true;
      },
    });
    return {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'application/json']]),
      body,
    };
  };

  const done = runStdioBridge({
    mcpUrl: 'http://127.0.0.1:18990/mcp',
    token: 'rbk_mcp_stream',
    input,
    output,
    fetchImpl,
    maxResponseBytes: 1024,
  });

  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'sse/test' }) + '\n');
  // Wait briefly until first SSE event is emitted BEFORE closing the SSE stream
  const waitStart = Date.now();
  while (receivedLines.length < 1 && Date.now() - waitStart < 1_000) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(receivedLines.length, 1);
  assert.deepEqual(receivedLines[0], { jsonrpc: '2.0', id: 1, partial: true });

  sseController.enqueue(encoder.encode('data: {"jsonrpc":"2.0","id":1,"done":true}\n\n'));
  sseController.close();

  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'utf8/test' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'oversized/test' }) + '\n');
  input.end();

  await done;

  assert.equal(receivedLines.length, 4);
  assert.deepEqual(receivedLines[1], { jsonrpc: '2.0', id: 1, done: true });
  assert.deepEqual(receivedLines[2], { jsonrpc: '2.0', id: 2, result: { text: '你好世界' } });
  assert.equal(receivedLines[3].id, 3);
  assert.equal(receivedLines[3].error.code, -32000);
  assert.match(receivedLines[3].error.message, /exceeded maximum size/);
  assert.equal(oversizedCancelled, true);
});
