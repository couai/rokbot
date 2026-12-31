import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { main, cliVersion, INIT_HELP } from '../src/main.mjs';
import { renderDockerCompose } from '../src/lib/state.mjs';
import { renderTerminalQr, encodeQrMatrix } from '../src/lib/qr.mjs';
import { displayWidth, truncateWidth } from '../src/tui/engine.mjs';
import { createTuiKeyHandler, createTuiState, getPanelActions, renderFrame, TUI_PANELS } from '../src/tui/app.mjs';
import {
  downloadTailcatBinary,
  getExternalTailcatStatus,
  installExternalTailcat,
  probeTailcatLink,
  startExternalTailcat,
  stopExternalTailcat,
  tailcatPaths,
  tailcatReleaseAssetName,
} from '../src/tailcat/manager.mjs';

const MOCK_LINK = `tailcat://connect/tc${'c'.repeat(42)}?port=8000`;

test('CLI version, help, and init --dry-run work cleanly', async () => {
  assert.match(cliVersion(), /^\d+\.\d+\.\d+/);
  const origOut = process.stdout.write.bind(process.stdout);
  let buf = '';
  process.stdout.write = (chunk) => { buf += String(chunk); return true; };
  try {
    assert.equal(await main(['--help']), 0);
    assert.match(buf, /Tailcat/);
    buf = '';
    assert.equal(await main(['tailcat', '--help']), 0);
    assert.match(buf, /cutover/);
    buf = '';
    assert.equal(await main(['init', '--dry-run', '--yes', '--mode', 'native', '--port', '19999']), 0);
    const parsed = JSON.parse(buf);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.port, 19999);
    assert.equal(parsed.mode, 'native');
  } finally {
    process.stdout.write = origOut;
  }
});

test('CLI subcommand --help / -h and help <cmd> exit cleanly without side effects', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-help-'));
  const nonExistentHome = path.join(tmpBase, 'should-not-exist');
  const origOut = process.stdout.write.bind(process.stdout);
  let buf = '';
  process.stdout.write = (chunk) => { buf += String(chunk); return true; };
  try {
    for (const args of [
      ['init', '--help', '--home', nonExistentHome],
      ['init', '-h', '--home', nonExistentHome],
      ['help', 'init'],
    ]) {
      buf = '';
      assert.equal(await main(args), 0);
      assert.equal(buf.trim(), INIT_HELP.trim());
      assert.equal(fs.existsSync(nonExistentHome), false);
      assert.equal(fs.existsSync(path.join(nonExistentHome, '.env')), false);
      assert.equal(fs.existsSync(path.join(nonExistentHome, 'rokbot.json')), false);
    }
    for (const sub of ['up', 'down', 'restart', 'status']) {
      buf = '';
      assert.equal(await main([sub, '--help', '--home', nonExistentHome]), 0);
      assert.match(buf, new RegExp(`rokbot ${sub}`));
      assert.equal(fs.existsSync(nonExistentHome), false);
    }
  } finally {
    process.stdout.write = origOut;
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('QR encoder produces valid terminal half-block QR output', () => {
  const qr = renderTerminalQr(MOCK_LINK, { margin: 1 });
  assert.ok(qr.includes('█') || qr.includes('▀') || qr.includes('▄'));
  const lines = qr.split('\n');
  assert.ok(lines.length >= 15);
  assert.equal(new Set(lines.map((l) => l.length)).size, 1);

  const checkMatrix = (text, expectedVer, expectedVInfo) => {
    const grid = encodeQrMatrix(text);
    assert.ok(grid);
    const size = expectedVer * 4 + 17;
    assert.equal(grid.length, size);
    // ISO/IEC 18004 format info for EC level L + mask 0 (0x77c4): MSB=1 at (8,0)/(size-1,8), LSB=0 at (0,8)/(8,size-1)
    assert.equal(grid[8][0], 1);
    assert.equal(grid[size - 1][8], 1);
    assert.equal(grid[0][8], 0);
    assert.equal(grid[8][size - 1], 0);
    assert.equal(grid[size - 8][8], 1);
    if (expectedVInfo !== undefined) {
      for (let i = 0; i < 18; i++) {
        const bit = (expectedVInfo >>> i) & 1;
        const r = size - 11 + (i % 3);
        const c = Math.floor(i / 3);
        assert.equal(grid[r][c], bit);
        assert.equal(grid[c][r], bit);
      }
    }
  };
  checkMatrix(`tailcat://connect/tc${'v'.repeat(117)}?port=8000`, 7, 0x07c94);
  checkMatrix(`tailcat://connect/tc${'w'.repeat(147)}?port=8000`, 8, 0x085bc);
  checkMatrix('z'.repeat(350), 12);
  assert.equal(encodeQrMatrix('z'.repeat(859)), null);
});

test('TUI engine calculates CJK display width accurately and renders all 8 panels cleanly', () => {
  assert.equal(displayWidth('abc'), 3);
  assert.equal(displayWidth('中文'), 4);
  assert.equal(displayWidth('\x1b[36mRokBot 控制台\x1b[0m'), 13);
  assert.equal(displayWidth(truncateWidth('非常长的中文标题测试字符串', 10)) <= 10, true);

  const state = createTuiState({ home: '/tmp/rokbot-test', origin: 'http://127.0.0.1:18990', mode: 'native' });
  state.data.health = { ok: true, version: '0.1.13' };
  state.data.authenticated = true;
  state.data.tailcat = { state: 'ready', serviceMode: 'launchd', dir: '/tmp/tc', binaryAvailable: true, endpoints: ['192.168.1.2:41641'] };
  for (let i = 0; i < TUI_PANELS.length; i++) {
    state.activePanel = i;
    const frame = renderFrame(state, 100, 30);
    assert.equal(frame.length, 30);
    assert.ok(frame.some((l) => l.includes('RokBot')));
  }
});

test('External Tailcat runner lifecycle (install -> start -> status -> probe -> stop) with mock helper & redaction', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-tc-'));
  const mockSrv = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: '0.1.13', bootId: 'mock-boot' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
  const mockPort = mockSrv.address().port;

  try {
    const mockBin = path.join(tmpRoot, 'mock-tailcat.mjs');
    fs.writeFileSync(
      mockBin,
      `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.once('line', (line) => {
  const cfg = JSON.parse(line);
  if (cfg.mode === 'serve') {
    process.stderr.write('endpoints changed: 192.168.1.9:41641, 203.0.113.8:50001\\n');
    process.stderr.write('netcheck: report: UDP=true privkey:supersecretprivatekeymaterial9999999999\\n');
    process.stdout.write(JSON.stringify({
      ready: true,
      identity: { Private: { Key: 'privkey:verysecret' }, Public: { Key: 'nodekey:pub123' } },
      status: { state: 'ready', listening: true, path: 'direct', publicKey: 'nodekey:pub123', link: '${MOCK_LINK}' }
    }) + '\\n');
    setInterval(() => {}, 10000);
  } else if (cfg.mode === 'forward') {
    process.stdout.write(JSON.stringify({
      ready: true,
      status: { state: 'ready', path: 'direct', localURL: 'http://127.0.0.1:${mockPort}' }
    }) + '\\n');
    setTimeout(() => process.exit(0), 5000);
  }
});
`,
      { mode: 0o755 },
    );
    fs.chmodSync(mockBin, 0o755);

    const tcDir = path.join(tmpRoot, 'tc');
    installExternalTailcat({ dir: tcDir, binaryPath: mockBin, target: `127.0.0.1:${mockPort}`, installService: false });
    const st = await startExternalTailcat({ dir: tcDir, waitMs: 8_000 });
    assert.equal(st.state, 'ready');
    assert.equal(st.link, MOCK_LINK);
    assert.ok(st.endpoints.includes('203.0.113.8:50001'));

    const p = tailcatPaths(tcDir);
    assert.equal(fs.existsSync(path.join(p.publicDir, 'status.json')), true);
    assert.equal(fs.readFileSync(path.join(p.publicDir, 'link'), 'utf8').trim(), MOCK_LINK);
    // Ensure public dir never exposes private identity JSON
    assert.equal(fs.existsSync(path.join(p.publicDir, 'tailcat.json')), false);
    // Ensure logs redact sensitive key material
    const logText = fs.readFileSync(p.logFile, 'utf8');
    assert.equal(logText.includes('supersecretprivatekeymaterial'), false);

    const probe = await probeTailcatLink({ binaryPath: st.binaryPath, link: st.link });
    assert.equal(probe.ok, true);
    assert.equal(probe.hostVersion, '0.1.13');

    const stopped = await stopExternalTailcat({ dir: tcDir });
    assert.notEqual(stopped.state, 'ready');
    assert.equal(getExternalTailcatStatus(tcDir).runnerAlive, false);
  } finally {
    await new Promise((r) => mockSrv.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('renderDockerCompose defaults to public GHCR images, real LLM mode, and healthy box dependency without exposing host-data to box', () => {
  const compose = renderDockerCompose({ port: 18990 });
  assert.match(compose, /image:\s*ghcr\.io\/hongfaqiu\/rokbot-box:latest/);
  assert.match(compose, /image:\s*ghcr\.io\/hongfaqiu\/rokbot-host:latest/);
  assert.match(compose, /ROKBOT_BOX_UPSTREAM_IMAGE:\s*ghcr\.io\/hongfaqiu\/rokbot-box:latest/);
  assert.match(compose, /ROKBOT_DEMO_LLM:\s*"0"/);
  assert.match(compose, /ROKBOT_HOST_MEMORY_MOUNTS:\s*"0"/);
  assert.match(compose, /BOXD_FS_ROOTS:\s*\/home\/box:\/workspace:\/tmp\s*\n/);
  assert.match(compose, /condition:\s*service_healthy/);
  assert.doesNotMatch(compose, /host-data:\/data:ro/);
  const boxSection = compose.slice(compose.indexOf('  box:'), compose.indexOf('  host:'));
  assert.doesNotMatch(boxSection, /host-data/);
  const hostSection = compose.slice(compose.indexOf('  host:'), compose.indexOf('\nvolumes:'));
  assert.match(hostSection, /- host-data:\/data/);
});

test('TUI key handler ignores concurrent actions while busy and has no stubbed dead menu actions', () => {
  const state = createTuiState({ home: '/tmp/rokbot-test', origin: 'http://127.0.0.1:18990', mode: 'native' });
  state.focusPane = 'content';
  let refreshCount = 0;
  let actionCalls = [];
  let cleanedUp = false;
  const onData = createTuiKeyHandler({
    state,
    repaint: () => {},
    cleanup: () => { cleanedUp = true; },
    refreshAll: () => { refreshCount += 1; },
    runAction: (id) => { actionCalls.push(id); },
  });

  // Busy blocks refresh, panel switches, navigation, and duplicate Enter actions.
  state.busy = '执行操作…';
  onData(Buffer.from('r'));
  onData(Buffer.from('\r'));
  onData(Buffer.from('3'));
  onData(Buffer.from('\x1b[B'));
  assert.equal(refreshCount, 0);
  assert.deepEqual(actionCalls, []);
  assert.equal(state.activePanel, 0);

  // Modal input still works even if state.busy is set.
  let resolvedValue = null;
  state.modal = { kind: 'input', value: 'ab', resolve: (v) => { resolvedValue = v; } };
  onData(Buffer.from('c'));
  onData(Buffer.from('\r'));
  assert.equal(resolvedValue, 'abc');
  assert.equal(state.modal, null);

  // Idle resumes normal action dispatch; q quits even when busy.
  state.busy = '';
  onData(Buffer.from('\r'));
  assert.deepEqual(actionCalls, ['refresh']);
  state.busy = '执行操作…';
  onData(Buffer.from('q'));
  assert.equal(cleanedUp, true);

  // Ensure every panel action ID is explicitly wired in app.mjs (no dead stub fallback).
  const appSrc = fs.readFileSync(new URL('../src/tui/app.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(appSrc, /已打开对应配置项/);
  for (let i = 0; i < TUI_PANELS.length; i++) {
    state.activePanel = i;
    const actions = getPanelActions(state);
    assert.ok(actions.length > 0);
    for (const act of actions) {
      assert.ok(
        appSrc.includes(`'${act.id}'`),
        `Action ${act.id} in panel ${TUI_PANELS[i].id} must be wired in tui/app.mjs`,
      );
    }
  }
});

function buildSingleFileTarGz(fileName, contentBuf, mode = 0o755) {
  const hdr = Buffer.alloc(512, 0);
  hdr.write(fileName, 0, Math.min(100, Buffer.byteLength(fileName)), 'utf8');
  hdr.write(mode.toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii');
  hdr.write('0000000\0', 108, 8, 'ascii');
  hdr.write('0000000\0', 116, 8, 'ascii');
  hdr.write(contentBuf.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  hdr.write('00000000000\0', 136, 12, 'ascii');
  hdr.fill(0x20, 148, 156);
  hdr[156] = '0'.charCodeAt(0);
  hdr.write('ustar\0', 257, 6, 'ascii');
  hdr.write('00', 263, 2, 'ascii');
  let chksum = 0;
  for (let i = 0; i < 512; i++) chksum += hdr[i];
  hdr.write(chksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  const padLen = (512 - (contentBuf.length % 512)) % 512;
  const tar = Buffer.concat([hdr, contentBuf, Buffer.alloc(padLen, 0), Buffer.alloc(1024, 0)]);
  return zlib.gzipSync(tar);
}

test('installExternalTailcat reports missing binary honestly and skips service registration', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-tc-nobin-'));
  const prevDisable = process.env.ROKBOT_TAILCAT_DISABLE_SYSTEM_SEARCH;
  process.env.ROKBOT_TAILCAT_DISABLE_SYSTEM_SEARCH = '1';
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  try {
    const tcDir = path.join(tmpRoot, 'tc');
    const res = installExternalTailcat({
      dir: tcDir,
      installService: true,
      searchSystem: false,
    });
    assert.equal(res.ok, false);
    assert.equal(res.configCreated, true);
    assert.equal(res.binaryAvailable, false);
    assert.equal(res.binaryPath, null);
    assert.equal(res.serviceInstalled, null);
    assert.equal(res.serviceSkippedReason, 'missing-binary');
    assert.equal(fs.readdirSync(tailcatPaths(tcDir).binDir).length, 0);

    const st = getExternalTailcatStatus(tcDir);
    assert.equal(st.configInstalled, true);
    assert.equal(st.installed, false);
    assert.equal(st.state, 'no-binary');

    assert.throws(
      () => installExternalTailcat({ dir: tcDir, binaryPath: path.join(tmpRoot, 'does-not-exist') }),
      /不存在或不可执行/,
    );

    let outBuf = '';
    process.stdout.write = (chunk) => { outBuf += String(chunk); return true; };
    process.stderr.write = () => true;
    const rcMissing = await main(['tailcat', 'install', '--dir', tcDir, '--no-download', '--json']);
    assert.equal(rcMissing, 1);
    const parsedMissing = JSON.parse(outBuf);
    assert.equal(parsedMissing.ok, false);
    assert.equal(parsedMissing.configCreated, true);
    assert.equal(parsedMissing.binaryAvailable, false);

    outBuf = '';
    const rcConfigOnly = await main(['tailcat', 'install', '--dir', tcDir, '--config-only', '--json']);
    assert.equal(rcConfigOnly, 0);
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
    if (prevDisable === undefined) delete process.env.ROKBOT_TAILCAT_DISABLE_SYSTEM_SEARCH;
    else process.env.ROKBOT_TAILCAT_DISABLE_SYSTEM_SEARCH = prevDisable;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('downloadTailcatBinary extracts verified tar.gz archive and rejects SHA-256 mismatch', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-tc-dl-'));
  const assetName = tailcatReleaseAssetName('linux', 'x64');
  assert.equal(assetName, 'rokbot-tailcat-linux-amd64.tar.gz');
  const binContent = Buffer.from('#!/bin/sh\necho ok\n', 'utf8');
  const archiveBuf = buildSingleFileTarGz('rokbot-tailcat', binContent, 0o755);
  const validSha = crypto.createHash('sha256').update(archiveBuf).digest('hex');
  let serveBadSha = false;

  const srv = http.createServer((req, res) => {
    if (req.url === '/SHA256SUMS.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`${serveBadSha ? '0'.repeat(64) : validSha}  ${assetName}\n`);
      return;
    }
    if (req.url === `/${assetName}`) {
      res.writeHead(200, { 'Content-Type': 'application/gzip' });
      res.end(archiveBuf);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const tcDir = path.join(tmpRoot, 'tc');
    const dl = await downloadTailcatBinary({
      dir: tcDir,
      releaseBaseUrl: baseUrl,
      platform: 'linux',
      arch: 'x64',
    });
    assert.equal(dl.ok, true);
    assert.equal(dl.verified, true);
    assert.equal(dl.sha256, validSha);
    assert.equal(fs.readFileSync(dl.binaryPath, 'utf8'), binContent.toString('utf8'));
    if (process.platform !== 'win32') {
      assert.ok((fs.statSync(dl.binaryPath).mode & 0o111) !== 0);
    }

    serveBadSha = true;
    await assert.rejects(
      () =>
        downloadTailcatBinary({
          dir: path.join(tmpRoot, 'tc-bad'),
          releaseBaseUrl: baseUrl,
          platform: 'linux',
          arch: 'x64',
        }),
      /SHA-256 校验失败/,
    );
  } finally {
    await new Promise((r) => srv.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('runner.mjs persists helper error state to both state/status.json and public/status.json', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-tc-err-'));
  try {
    const mockBin = path.join(tmpRoot, 'mock-err-tailcat.mjs');
    fs.writeFileSync(
      mockBin,
      `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.once('line', () => {
  process.stdout.write(JSON.stringify({ error: 'Tailcat relay unavailable' }) + '\\n');
  setTimeout(() => process.exit(1), 80);
});
`,
      { mode: 0o755 },
    );
    fs.chmodSync(mockBin, 0o755);

    const tcDir = path.join(tmpRoot, 'tc');
    installExternalTailcat({ dir: tcDir, binaryPath: mockBin, installService: false });
    const st = await startExternalTailcat({ dir: tcDir, waitMs: 5_000 });
    assert.equal(st.state, 'error');
    assert.equal(st.error, 'Tailcat relay unavailable');

    const p = tailcatPaths(tcDir);
    const stateStatus = JSON.parse(fs.readFileSync(p.statusFile, 'utf8'));
    const publicStatus = JSON.parse(fs.readFileSync(path.join(p.publicDir, 'status.json'), 'utf8'));
    assert.equal(stateStatus.state, 'error');
    assert.equal(stateStatus.error, 'Tailcat relay unavailable');
    assert.equal(publicStatus.state, 'error');
    assert.equal(publicStatus.error, 'Tailcat relay unavailable');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('probeTailcatLink attaches relay fallback hint on helper error or early exit', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-probe-hint-'));
  try {
    const errBin = path.join(tmpRoot, 'mock-probe-err.mjs');
    fs.writeFileSync(
      errBin,
      `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.once('line', () => {
  process.stdout.write(JSON.stringify({ error: 'Connection reset by peer' }) + '\\n');
  setTimeout(() => process.exit(1), 50);
});
`,
      { mode: 0o755 },
    );
    fs.chmodSync(errBin, 0o755);

    await assert.rejects(
      () => probeTailcatLink({ binaryPath: errBin, link: MOCK_LINK, timeoutMs: 2_000 }),
      (err) => {
        const msg = String(err?.message || '');
        assert.match(msg, /Connection reset by peer/);
        assert.match(msg, /tc304a\.ipn\.dev/);
        assert.match(msg, /rokbot tailcat config --relay/);
        return true;
      },
    );

    const exitBin = path.join(tmpRoot, 'mock-probe-exit.mjs');
    fs.writeFileSync(exitBin, `#!/usr/bin/env node\nprocess.exit(2);\n`, { mode: 0o755 });
    fs.chmodSync(exitBin, 0o755);

    await assert.rejects(
      () => probeTailcatLink({ binaryPath: exitBin, link: MOCK_LINK, timeoutMs: 2_000 }),
      (err) => {
        const msg = String(err?.message || '');
        assert.match(msg, /提前退出/);
        assert.match(msg, /tc304a\.ipn\.dev/);
        assert.match(msg, /rokbot tailcat config --relay/);
        return true;
      },
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
