import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { isPidAlive, pidFile, stopNativeHost } from '../src/lib/host-runtime.mjs';
import { renderSystemdUnit } from '../src/tailcat/manager.mjs';

async function waitUntil(pred, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('waitUntil timed out');
}

test('renderSystemdUnit quotes ExecStart/Environment cleanly and rejects control chars, quotes, and % specifiers', () => {
  const unit = renderSystemdUnit({
    nodeBin: '/usr/local/bin/node',
    dir: '/home/user/rokbot tailcat',
    binary: '/home/user/rokbot tailcat/bin/rokbot-tailcat',
    target: '127.0.0.1:18990',
    port: 8000,
  });

  assert.match(unit, /^ExecStart="\/usr\/local\/bin\/node" "\/home\/user\/rokbot tailcat\/runner\.mjs"$/m);
  assert.match(unit, /^Environment="TAILCAT_DIR=\/home\/user\/rokbot tailcat"$/m);
  assert.match(unit, /^Environment="TAILCAT_BINARY=\/home\/user\/rokbot tailcat\/bin\/rokbot-tailcat"$/m);
  assert.match(unit, /^Environment="TAILCAT_TARGET=127\.0\.0\.1:18990"$/m);
  assert.match(unit, /^Environment="TAILCAT_PORT=8000"$/m);

  const valid = {
    nodeBin: '/usr/bin/node',
    dir: '/var/lib/rokbot-tailcat',
    binary: '/var/lib/rokbot-tailcat/bin/rokbot-tailcat',
    target: '127.0.0.1:18990',
    port: 8443,
  };

  for (const field of ['nodeBin', 'dir', 'binary', 'target']) {
    for (const bad of ['foo\nExecStartPre=/bin/sh', 'foo\rbar', 'foo\0bar', 'foo"bar', "foo'bar", '%n/evil']) {
      assert.throws(() => renderSystemdUnit({ ...valid, [field]: bad }), /Invalid systemd unit/);
    }
  }

  for (const badPort of ['8000\nRestart=always', '8000"', '%p', '0', '70000', 'abc']) {
    assert.throws(() => renderSystemdUnit({ ...valid, port: badPort }), /Invalid systemd unit/);
  }
});

test('stopNativeHost escalates to SIGKILL when SIGTERM is ignored and removes host.pid only after exit', async () => {
  if (process.platform === 'win32') return;

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-stop-sigkill-'));
  const home = path.join(tmpRoot, 'inst');
  fs.mkdirSync(home, { recursive: true });

  const child = spawn(
    process.execPath,
    ['-e', "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setInterval(() => {}, 60000);"],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('child ready timeout')), 3000);
      child.stdout.on('data', (chunk) => {
        if (String(chunk).includes('ready')) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    assert.ok(child.pid > 0);
    fs.writeFileSync(pidFile(home), `${child.pid}\n`, 'utf8');

    const res = await stopNativeHost(home, { timeoutMs: 250, sigkillWaitMs: 3000 });
    assert.equal(res.stopped, true);
    assert.equal(res.escalated, true);
    assert.equal(res.pid, child.pid);

    await waitUntil(() => !isPidAlive(child.pid), 2000);
    assert.equal(isPidAlive(child.pid), false);
    assert.equal(fs.existsSync(pidFile(home)), false);
  } finally {
    if (child.pid && isPidAlive(child.pid)) {
      try {
        process.kill(child.pid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('stopNativeHost preserves host.pid if process remains alive even after SIGKILL attempt', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-stop-alive-'));
  const home = path.join(tmpRoot, 'inst');
  fs.mkdirSync(home, { recursive: true });
  const fakePid = 987654;
  fs.writeFileSync(pidFile(home), `${fakePid}\n`, 'utf8');

  const signals = [];
  const killMock = mock.method(process, 'kill', (pid, sig) => {
    if (pid === fakePid) {
      if (sig === 0) return true;
      signals.push(sig);
      return true;
    }
    return true;
  });

  try {
    const res = await stopNativeHost(home, { timeoutMs: 50, sigkillWaitMs: 80 });
    assert.equal(res.stopped, false);
    assert.equal(res.escalated, true);
    assert.equal(res.pid, fakePid);
    assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
    assert.equal(fs.existsSync(pidFile(home)), true);
  } finally {
    killMock.mock.restore();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
