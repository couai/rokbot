import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { main, cliVersion } from '../src/main.mjs';
import { renderDockerCompose } from '../src/lib/state.mjs';
import { renderTerminalQr } from '../src/lib/qr.mjs';
import { displayWidth, truncateWidth } from '../src/tui/engine.mjs';
import { createTuiState, renderFrame, TUI_PANELS } from '../src/tui/app.mjs';
import {
  getExternalTailcatStatus,
  installExternalTailcat,
  probeTailcatLink,
  startExternalTailcat,
  stopExternalTailcat,
  tailcatPaths,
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

test('QR encoder produces valid terminal half-block QR output', () => {
  const qr = renderTerminalQr(MOCK_LINK, { margin: 1 });
  assert.ok(qr.includes('█') || qr.includes('▀') || qr.includes('▄'));
  const lines = qr.split('\n');
  assert.ok(lines.length >= 15);
  assert.equal(new Set(lines.map((l) => l.length)).size, 1);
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

test('renderDockerCompose defaults to public GHCR images, real LLM mode, and healthy box dependency', () => {
  const compose = renderDockerCompose({ port: 18990 });
  assert.match(compose, /image:\s*ghcr\.io\/hongfaqiu\/rokbot-box:latest/);
  assert.match(compose, /image:\s*ghcr\.io\/hongfaqiu\/rokbot-host:latest/);
  assert.match(compose, /ROKBOT_BOX_UPSTREAM_IMAGE:\s*ghcr\.io\/hongfaqiu\/rokbot-box:latest/);
  assert.match(compose, /ROKBOT_DEMO_LLM:\s*"0"/);
  assert.match(compose, /condition:\s*service_healthy/);
});
