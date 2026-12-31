import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { stripCliContextFlags } from '../src/main.mjs';
import { isPidAlive } from '../src/lib/host-runtime.mjs';
import { writeState } from '../src/lib/state.mjs';
import { redactSecrets } from '../src/lib/util.mjs';
import { stopExternalTailcat, tailcatPaths } from '../src/tailcat/manager.mjs';

const RUNNER_SRC = fileURLToPath(new URL('../src/tailcat/runner.mjs', import.meta.url));
const CLI_BIN = fileURLToPath(new URL('../bin/rokbot.mjs', import.meta.url));

function runCli(args, envOverrides = {}) {
  const env = { ...process.env };
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const res = spawnSync(process.execPath, [CLI_BIN, ...args], {
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15_000,
  });
  return {
    code: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

test('stripCliContextFlags strips --home and --url in both forms while preserving other args and -- terminator', () => {
  assert.deepEqual(
    stripCliContextFlags(['status', '--home', '/tmp/a', '--url', 'http://127.0.0.1:18990', '--json']),
    ['status', '--json'],
  );
  assert.deepEqual(
    stripCliContextFlags(['--home=/tmp/a', 'route', '--url=http://127.0.0.1:18990', '--', '--home', 'literal']),
    ['route', '--', '--home', 'literal'],
  );
});

test('rokbot admin and offline rokbot config strip --home/--url and inject instance ROKBOT_DATA_DIR', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-home-'));
  const prevHostBin = process.env.ROKBOT_HOST_BIN;
  const prevDataDir = process.env.ROKBOT_DATA_DIR;
  try {
    const instHome = path.join(tmpRoot, 'inst-custom');
    const hostEntry = path.join(instHome, 'host', 'dist', 'cli.standalone.mjs');
    fs.mkdirSync(path.dirname(hostEntry), { recursive: true });
    fs.writeFileSync(
      path.join(instHome, '.env'),
      'ROKBOT_DATA_DIR=./custom-data\nROKBOT_TEST_MARKER=from-instance-env\n',
      'utf8',
    );
    fs.writeFileSync(
      hostEntry,
      `const args = process.argv.slice(2);
for (const a of args) {
  if (a === '--home' || a.startsWith('--home=') || a === '--url' || a.startsWith('--url=')) {
    process.stderr.write('unknown option: ' + a + '\\n');
    process.exit(2);
  }
}
process.stdout.write(JSON.stringify({
  argv: args,
  cwd: process.cwd(),
  dataDir: process.env.ROKBOT_DATA_DIR,
  marker: process.env.ROKBOT_TEST_MARKER,
}) + '\\n');
`,
      'utf8',
    );

    const cleanEnv = { ROKBOT_HOST_BIN: undefined, ROKBOT_DATA_DIR: undefined };

    const adminRes = runCli(['admin', 'status', '--home', instHome, '--url', 'http://127.0.0.1:19991', '--json'], cleanEnv);
    assert.equal(adminRes.code, 0, adminRes.stderr);
    const adminPayload = JSON.parse(adminRes.stdout.trim());
    assert.deepEqual(adminPayload.argv, ['admin', 'status', '--json']);
    assert.equal(path.resolve(adminPayload.dataDir), path.resolve(instHome, 'custom-data'));
    assert.equal(adminPayload.marker, 'from-instance-env');

    const cfgRes = runCli(['config', 'route', `--home=${instHome}`, '--url=http://127.0.0.1:19991'], cleanEnv);
    assert.equal(cfgRes.code, 0, cfgRes.stderr);
    const cfgPayload = JSON.parse(cfgRes.stdout.trim());
    assert.deepEqual(cfgPayload.argv, ['config', 'route']);
    assert.equal(path.resolve(cfgPayload.dataDir), path.resolve(instHome, 'custom-data'));

    const cfgFlagBeforeSub = runCli(['config', '--home', instHome, 'route', '--json'], cleanEnv);
    assert.equal(cfgFlagBeforeSub.code, 0, cfgFlagBeforeSub.stderr);
    const cfgBeforePayload = JSON.parse(cfgFlagBeforeSub.stdout.trim());
    assert.deepEqual(cfgBeforePayload.argv, ['config', 'route', '--json']);

    // Instance without ROKBOT_DATA_DIR in .env defaults to <home>/data (never ./.data in process.cwd())
    const defaultHomeDir = path.join(tmpRoot, 'inst-default');
    const defaultHostEntry = path.join(defaultHomeDir, 'host', 'dist', 'cli.standalone.mjs');
    fs.mkdirSync(path.dirname(defaultHostEntry), { recursive: true });
    fs.copyFileSync(hostEntry, defaultHostEntry);
    const defRes = runCli(['admin', 'status', '--home', defaultHomeDir], cleanEnv);
    assert.equal(defRes.code, 0, defRes.stderr);
    const defPayload = JSON.parse(defRes.stdout.trim());
    assert.equal(path.resolve(defPayload.dataDir), path.resolve(defaultHomeDir, 'data'));
  } finally {
    if (prevHostBin === undefined) delete process.env.ROKBOT_HOST_BIN;
    else process.env.ROKBOT_HOST_BIN = prevHostBin;
    if (prevDataDir === undefined) delete process.env.ROKBOT_DATA_DIR;
    else process.env.ROKBOT_DATA_DIR = prevDataDir;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('rokbot restart handles docker mode via docker compose stop + up -d', async () => {
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-docker-restart-')));
  const prevPath = process.env.PATH;
  const prevDockerBin = process.env.ROKBOT_DOCKER_BIN;
  try {
    const instHome = path.join(tmpRoot, 'docker-inst');
    const fakeBin = path.join(tmpRoot, 'fake-bin');
    const logFile = path.join(tmpRoot, 'docker-calls.log');
    fs.mkdirSync(fakeBin, { recursive: true });
    writeState(instHome, { mode: 'docker', port: 18990, publicUrl: 'http://127.0.0.1:18990' });

    const helperJs = path.join(fakeBin, 'fake-docker.mjs');
    fs.writeFileSync(
      helperJs,
      `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }) + '\\n');
`,
      'utf8',
    );
    let envOverrides;
    if (process.platform === 'win32') {
      const cmdPath = path.join(fakeBin, 'docker.cmd');
      fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${helperJs}" %*\r\n`, 'utf8');
      envOverrides = { ROKBOT_DOCKER_BIN: cmdPath };
    } else {
      const shPath = path.join(fakeBin, 'docker');
      fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${helperJs}" "$@"\n`, { mode: 0o755 });
      fs.chmodSync(shPath, 0o755);
      envOverrides = { PATH: `${fakeBin}${path.delimiter}${prevPath || ''}`, ROKBOT_DOCKER_BIN: undefined };
    }

    const res = runCli(['restart', '--home', instHome], envOverrides);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /Docker 服务已重启/);

    const calls = fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].args, ['compose', 'stop']);
    assert.equal(path.resolve(calls[0].cwd), path.resolve(instHome));
    assert.deepEqual(calls[1].args, ['compose', 'up', '-d']);
    assert.equal(path.resolve(calls[1].cwd), path.resolve(instHome));
  } finally {
    process.env.PATH = prevPath;
    if (prevDockerBin === undefined) delete process.env.ROKBOT_DOCKER_BIN;
    else process.env.ROKBOT_DOCKER_BIN = prevDockerBin;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('stopExternalTailcat terminates both runnerPid and helper st.pid so helper is never orphaned', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-tc-stop-'));
  const tcDir = path.join(tmpRoot, 'tc');
  const p = tailcatPaths(tcDir);
  fs.mkdirSync(p.stateDir, { recursive: true });
  fs.mkdirSync(p.publicDir, { recursive: true });

  const sleeperArgs = ['-e', 'setInterval(() => {}, 60000)'];
  const runnerProc = spawn(process.execPath, sleeperArgs, { stdio: 'ignore', windowsHide: true });
  const helperProc = spawn(process.execPath, sleeperArgs, { stdio: 'ignore', windowsHide: true });

  try {
    assert.ok(runnerProc.pid > 0 && helperProc.pid > 0);
    assert.equal(isPidAlive(runnerProc.pid), true);
    assert.equal(isPidAlive(helperProc.pid), true);

    fs.writeFileSync(p.pidFile, `${runnerProc.pid}\n`, 'utf8');
    fs.writeFileSync(
      p.statusFile,
      JSON.stringify({
        pid: helperProc.pid,
        runnerPid: runnerProc.pid,
        updatedAt: new Date().toISOString(),
        state: 'ready',
        listening: true,
      }),
      'utf8',
    );

    const stopped = await stopExternalTailcat({ dir: tcDir });
    assert.notEqual(stopped.state, 'ready');
    assert.equal(isPidAlive(runnerProc.pid), false);
    assert.equal(isPidAlive(helperProc.pid), false);
  } finally {
    for (const proc of [runnerProc, helperProc]) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // already exited
      }
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('runner.mjs uses fileURLToPath(import.meta.url) and resolves Windows paths with spaces cleanly', () => {
  const src = fs.readFileSync(RUNNER_SRC, 'utf8');
  assert.match(src, /fileURLToPath\(import\.meta\.url\)/);
  assert.doesNotMatch(src, /new URL\(import\.meta\.url\)\.pathname/);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot runner space '));
  try {
    const runnerCopy = path.join(tmpRoot, 'runner.mjs');
    const stateDir = path.join(tmpRoot, 'state');
    fs.copyFileSync(RUNNER_SRC, runnerCopy);
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'tailcat.json'), JSON.stringify({ version: 1, enabled: false }), 'utf8');

    const env = { ...process.env };
    delete env.TAILCAT_DIR;
    const res = spawnSync(process.execPath, [runnerCopy], {
      encoding: 'utf8',
      env,
      timeout: 10_000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /enabled=false; exiting cleanly/);
    assert.equal(fs.existsSync(path.join(tmpRoot, 'public')), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('redactSecrets preserves long Unix filesystem paths while still redacting tokens and keys', () => {
  const ciUnixPath = '/tmp/rokbot-cli-home-NSCboK/inst-custom/custom-data';
  const dotDirUnixPath = '/home/runner/.rokbot/instances/prod-cluster-alpha/custom-data-dir';
  assert.ok(ciUnixPath.length >= 48);
  assert.ok(dotDirUnixPath.length >= 60);

  assert.equal(redactSecrets(ciUnixPath), ciUnixPath);
  assert.equal(redactSecrets(dotDirUnixPath), dotDirUnixPath);
  const jsonLine = JSON.stringify({ dataDir: ciUnixPath, altDir: dotDirUnixPath });
  assert.equal(redactSecrets(jsonLine), jsonLine);

  // Real secrets must remain redacted
  assert.equal(redactSecrets('key=sk-proj-1234567890abcdef1234567890abcdef'), 'key=<redacted>');
  assert.equal(redactSecrets('tok=ghp_1234567890abcdef1234567890abcdef'), 'tok=<redacted>');
  assert.equal(
    redactSecrets('Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.signature'),
    'Authorization: <redacted>',
  );
  assert.equal(
    redactSecrets('peer=nodekey:0123456789abcdef0123456789abcdef0123456789abcdef'),
    'peer=nodekey:<redacted>',
  );

  // 64-char base64 tokens (with '+' and '/' or '/' alone in the middle) must still be redacted
  const b64WithPlusAndSlash = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const b64WithSlashOnly = 'YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXoxMjM0NTY3ODkw/1234567890abcde';
  assert.equal(b64WithPlusAndSlash.length, 64);
  assert.equal(b64WithSlashOnly.length, 64);
  assert.equal(redactSecrets(`secret=${b64WithPlusAndSlash}`), 'secret=<redacted>');
  assert.equal(redactSecrets(`secret=${b64WithSlashOnly}`), 'secret=<redacted>');

  // A Unix-like path whose segment itself is a 48+ char secret must still be redacted
  const pathWithSecretSegment = '/api/v1/tokens/ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  assert.equal(redactSecrets(pathWithSecretSegment), '<redacted>');
});
