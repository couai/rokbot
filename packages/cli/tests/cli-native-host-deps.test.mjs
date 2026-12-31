import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import {
  downloadHostBundle,
  ensureNativeHostDeps,
  isManagedNativeHostEntry,
  nativeHostDepsMissing,
  nativeHostRootDir,
  pidFile,
  probeNativeHostDeps,
  runNativeHostSubcommand,
  startNativeHost,
  stopNativeHost,
} from '../src/lib/host-runtime.mjs';
import { main } from '../src/main.mjs';
import { writePrivateFile } from '../src/lib/util.mjs';

function buildTarGz(files) {
  const chunks = [];
  for (const { name, content, mode = 0o644 } of files) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const hdr = Buffer.alloc(512, 0);
    hdr.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8');
    hdr.write(mode.toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii');
    hdr.write('0000000\0', 108, 8, 'ascii');
    hdr.write('0000000\0', 116, 8, 'ascii');
    hdr.write(buf.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    hdr.write('00000000000\0', 136, 12, 'ascii');
    hdr.fill(0x20, 148, 156);
    hdr[156] = '0'.charCodeAt(0);
    hdr.write('ustar\0', 257, 6, 'ascii');
    hdr.write('00', 263, 2, 'ascii');
    let chksum = 0;
    for (let i = 0; i < 512; i++) chksum += hdr[i];
    hdr.write(chksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    const padLen = (512 - (buf.length % 512)) % 512;
    chunks.push(hdr, buf, Buffer.alloc(padLen, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks));
}

function makeFakeHostFiles(pkgDeps = { 'better-sqlite3': '^13.2.0' }) {
  const pkg = JSON.stringify({ name: '@rokbot/host', version: '0.3.6', type: 'module', dependencies: pkgDeps });
  const hostEntry = `#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
if (!fs.existsSync(path.join(root, 'node_modules', 'better-sqlite3', 'package.json'))) {
  console.error('Error [ERR_MODULE_NOT_FOUND]: Cannot find package \\'better-sqlite3\\'');
  process.exit(1);
}
const portArg = process.argv.indexOf('--port');
const port = Number(process.argv[portArg + 1]);
const srv = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, initialized: true, version: '0.3.6' }));
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(port, '127.0.0.1');
process.on('SIGTERM', () => { srv.close(() => process.exit(0)); setTimeout(() => process.exit(0), 500).unref(); });
`;
  return { pkg, hostEntry };
}

function writeWorkingDepStubs(rootDir) {
  const sqliteDir = path.join(rootDir, 'node_modules', 'better-sqlite3');
  fs.mkdirSync(sqliteDir, { recursive: true });
  fs.writeFileSync(path.join(sqliteDir, 'package.json'), JSON.stringify({ name: 'better-sqlite3', main: 'index.js' }));
  fs.writeFileSync(path.join(sqliteDir, 'index.js'), 'module.exports = class Database { close() {} };\n');
  const wsDir = path.join(rootDir, 'node_modules', 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'package.json'), JSON.stringify({ name: 'ws', main: 'index.js' }));
  fs.writeFileSync(path.join(wsDir, 'index.js'), 'module.exports = class WebSocket {};\n');
}

function writeFakeNpm(dir, { createDep = true, fixOnRebuildOnly = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const helper = path.join(dir, 'fake-npm.mjs');
  const writeStubsCode = `
function writeStubs(rootDir) {
  const sqliteDir = path.join(rootDir, 'node_modules', 'better-sqlite3');
  fs.mkdirSync(sqliteDir, { recursive: true });
  fs.writeFileSync(path.join(sqliteDir, 'package.json'), JSON.stringify({ name: 'better-sqlite3', main: 'index.js' }));
  fs.writeFileSync(path.join(sqliteDir, 'index.js'), 'module.exports = class Database { close() {} };\\n');
  const wsDir = path.join(rootDir, 'node_modules', 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'package.json'), JSON.stringify({ name: 'ws', main: 'index.js' }));
  fs.writeFileSync(path.join(wsDir, 'index.js'), 'module.exports = class WebSocket {};\\n');
}
`;
  fs.writeFileSync(
    helper,
    `import fs from 'node:fs';
import path from 'node:path';
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(path.join(dir, 'npm-calls.log'))}, JSON.stringify({ argv, cwd: process.cwd() }) + '\\n');
${writeStubsCode}
if (${JSON.stringify(createDep)}) {
  if (${JSON.stringify(fixOnRebuildOnly)}) {
    if (argv[0] === 'rebuild') writeStubs(process.cwd());
  } else {
    writeStubs(process.cwd());
  }
}
`,
    'utf8',
  );
  if (process.platform === 'win32') {
    const cmd = path.join(dir, 'npm.cmd');
    fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${helper}" %*\r\n`, 'utf8');
    return cmd;
  }
  const sh = path.join(dir, 'npm');
  fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${helper}" "$@"\n`, { mode: 0o755 });
  fs.chmodSync(sh, 0o755);
  return sh;
}

function makeFakeNodeDir(dir, opts) {
  fs.mkdirSync(dir, { recursive: true });
  const nodePath = path.join(dir, process.platform === 'win32' ? 'node.exe' : 'node');
  try {
    fs.symlinkSync(process.execPath, nodePath);
  } catch {
    return null;
  }
  if (opts?.withNpm !== false) writeFakeNpm(dir, opts);
  return nodePath;
}

function withExecPath(nodePath) {
  const prev = process.execPath;
  const desc = Object.getOwnPropertyDescriptor(process, 'execPath');
  Object.defineProperty(process, 'execPath', { value: nodePath, configurable: true, writable: true, enumerable: true });
  return () => {
    if (desc) Object.defineProperty(process, 'execPath', desc);
    else process.execPath = prev;
  };
}

function readNpmCalls(dir) {
  const log = path.join(dir, 'npm-calls.log');
  if (!fs.existsSync(log)) return [];
  return fs
    .readFileSync(log, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

test('nativeHostRootDir / nativeHostDepsMissing verify loadability of better-sqlite3 and ws', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-deps-detect-'));
  try {
    const entry = path.join(root, 'host', 'dist', 'cli.standalone.mjs');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, '// stub\n');
    assert.equal(nativeHostRootDir(entry), path.join(root, 'host'));
    assert.equal(nativeHostDepsMissing(entry), true);

    // package.json-only without loadable entrypoint/ws must still fail.
    fs.mkdirSync(path.join(root, 'host', 'node_modules', 'better-sqlite3'), { recursive: true });
    fs.writeFileSync(path.join(root, 'host', 'node_modules', 'better-sqlite3', 'package.json'), '{}');
    assert.equal(nativeHostDepsMissing(entry), true);

    // Working better-sqlite3 + ws stubs pass.
    writeWorkingDepStubs(path.join(root, 'host'));
    assert.equal(nativeHostDepsMissing(entry), false);
    assert.equal(probeNativeHostDeps(entry).ok, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ensureNativeHostDeps runs npm install --omit=dev once in managed host dir when node_modules is missing', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-deps-ensure-'));
  const prevPath = process.env.PATH;
  let restoreExec = null;
  try {
    const home = path.join(tmpRoot, 'inst');
    const hostRoot = path.join(home, 'host');
    const entry = path.join(hostRoot, 'dist', 'cli.standalone.mjs');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, '// stub\n');
    fs.writeFileSync(path.join(hostRoot, 'package.json'), JSON.stringify({ name: '@rokbot/host', dependencies: { 'better-sqlite3': '^13.2.0', ws: '^8.23.2' } }));

    const fakeBin = path.join(tmpRoot, 'fake-bin');
    const fakeNode = makeFakeNodeDir(fakeBin);
    if (!fakeNode) return;
    restoreExec = withExecPath(fakeNode);
    process.env.PATH = `${path.join(tmpRoot, 'empty-path')}${path.delimiter}${prevPath || ''}`;

    const progress = [];
    assert.equal(ensureNativeHostDeps(entry, { home, source: 'instance', onProgress: (m) => progress.push(m) }), true);
    assert.equal(nativeHostDepsMissing(entry), false);
    assert.equal(progress.length, 1);
    const calls = readNpmCalls(fakeBin);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].argv, ['install', '--omit=dev', '--no-audit', '--no-fund']);
    assert.equal(fs.realpathSync(calls[0].cwd), fs.realpathSync(hostRoot));

    // Second call is a no-op once deps are present.
    assert.equal(ensureNativeHostDeps(entry, { home, source: 'instance' }), false);
    assert.equal(readNpmCalls(fakeBin).length, 1);
  } finally {
    if (restoreExec) restoreExec();
    process.env.PATH = prevPath;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('ensureNativeHostDeps fails with an actionable error when npm is unavailable', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-deps-nonpm-'));
  const prevPath = process.env.PATH;
  let restoreExec = null;
  try {
    const home = path.join(tmpRoot, 'inst');
    const hostRoot = path.join(home, 'host');
    const entry = path.join(hostRoot, 'dist', 'cli.standalone.mjs');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, '// stub\n');
    fs.writeFileSync(path.join(hostRoot, 'package.json'), JSON.stringify({ name: '@rokbot/host', dependencies: {} }));
    const nodeOnly = path.join(tmpRoot, 'node-only');
    const fakeNode = makeFakeNodeDir(nodeOnly, { withNpm: false });
    if (!fakeNode) return;
    restoreExec = withExecPath(fakeNode);
    process.env.PATH = path.join(tmpRoot, 'empty-path');
    fs.mkdirSync(process.env.PATH, { recursive: true });
    assert.throws(() => ensureNativeHostDeps(entry, { home, source: 'instance' }), /找不到 npm/);
  } finally {
    if (restoreExec) restoreExec();
    process.env.PATH = prevPath;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('downloadHostBundle keeps node_modules across reinstall when dependencies are unchanged', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-dl-keepmods-'));
  let deps = { 'better-sqlite3': '^13.2.0' };
  let archive = null;
  const srv = http.createServer((req, res) => {
    if (req.url === '/host.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          version: '0.3.6',
          downloadUrl: `http://127.0.0.1:${srv.address().port}/host.tar.gz`,
          sha256: crypto.createHash('sha256').update(archive).digest('hex'),
        }),
      );
      return;
    }
    if (req.url === '/host.tar.gz') {
      res.writeHead(200, { 'Content-Type': 'application/gzip' });
      res.end(archive);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const rebuild = () => {
    const { pkg, hostEntry } = makeFakeHostFiles(deps);
    archive = buildTarGz([
      { name: 'package.json', content: pkg },
      { name: 'dist/cli.standalone.mjs', content: hostEntry },
    ]);
  };
  rebuild();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  try {
    const home = path.join(tmpRoot, 'inst');
    await downloadHostBundle(home, { updatesUrl: baseUrl });
    const modsMarker = path.join(home, 'host', 'node_modules', 'better-sqlite3', 'package.json');
    fs.mkdirSync(path.dirname(modsMarker), { recursive: true });
    fs.writeFileSync(modsMarker, '{"installed":true}');

    // Same dependencies: node_modules is preserved across the re-extract.
    await downloadHostBundle(home, { updatesUrl: baseUrl });
    assert.equal(fs.existsSync(modsMarker), true);
    assert.equal(fs.readFileSync(modsMarker, 'utf8'), '{"installed":true}');

    // Changed dependencies: node_modules is dropped so it gets reinstalled.
    deps = { 'better-sqlite3': '^13.2.0', ws: '^8.23.2' };
    rebuild();
    await downloadHostBundle(home, { updatesUrl: baseUrl });
    assert.equal(fs.existsSync(modsMarker), false);
  } finally {
    await new Promise((r) => srv.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('startNativeHost bootstraps missing host dependencies before spawning (fresh native init)', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-start-bootstrap-'));
  const prevPath = process.env.PATH;
  let restoreExec = null;
  let srv = null;
  try {
    const home = path.join(tmpRoot, 'inst');
    const hostRoot = path.join(home, 'host');
    const entry = path.join(hostRoot, 'dist', 'cli.standalone.mjs');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    const { pkg, hostEntry } = makeFakeHostFiles();
    fs.writeFileSync(entry, hostEntry);
    fs.writeFileSync(path.join(hostRoot, 'package.json'), pkg);

    const port = await freePort();
    writePrivateFile(
      path.join(home, '.env'),
      `HOST=127.0.0.1\nPORT=${port}\nROKBOT_LISTEN_ADDRESS=127.0.0.1\nROKBOT_PUBLIC_PORT=${port}\nROKBOT_PUBLIC_URL=http://127.0.0.1:${port}\nROKBOT_DATA_DIR=./data\nROKBOT_BOX_MODE=host\n`,
    );

    const fakeBin = path.join(tmpRoot, 'fake-bin');
    const fakeNode = makeFakeNodeDir(fakeBin);
    if (!fakeNode) return;
    restoreExec = withExecPath(fakeNode);
    process.env.PATH = `${path.join(tmpRoot, 'empty-path')}${path.delimiter}${prevPath || ''}`;

    const progress = [];
    const r = await startNativeHost(home, { mode: 'native', port }, { onProgress: (m) => progress.push(m) });
    assert.equal(r.alreadyRunning, false);
    assert.equal(r.health?.ok, true);
    assert.equal(nativeHostDepsMissing(entry), false);
    assert.ok(progress.some((m) => /npm install/.test(m)));
    assert.equal(readNpmCalls(fakeBin).length, 1);
    assert.equal(fs.realpathSync(readNpmCalls(fakeBin)[0].cwd), fs.realpathSync(hostRoot));

    const stopped = await stopNativeHost(home);
    assert.equal(stopped.stopped, true);
  } finally {
    if (restoreExec) restoreExec();
    process.env.PATH = prevPath;
    if (srv) await new Promise((r) => srv.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('custom ROKBOT_HOST_BIN never triggers npm install even when deps are missing or hoisted', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-custom-bin-'));
  const prevPath = process.env.PATH;
  const prevHostBin = process.env.ROKBOT_HOST_BIN;
  try {
    const home = path.join(tmpRoot, 'inst');
    const customRoot = path.join(tmpRoot, 'user-workspace', 'packages', 'host');
    const customEntry = path.join(customRoot, 'dist', 'cli.standalone.mjs');
    fs.mkdirSync(path.dirname(customEntry), { recursive: true });
    const { pkg, hostEntry } = makeFakeHostFiles();
    fs.writeFileSync(customEntry, hostEntry);
    fs.writeFileSync(path.join(customRoot, 'package.json'), pkg);

    const fakeBin = path.join(tmpRoot, 'fake-bin');
    writeFakeNpm(fakeBin);
    process.env.PATH = `${fakeBin}${path.delimiter}${prevPath || ''}`;
    process.env.ROKBOT_HOST_BIN = customEntry;

    assert.equal(isManagedNativeHostEntry(home, { entry: customEntry, source: 'env:ROKBOT_HOST_BIN' }), false);
    assert.equal(isManagedNativeHostEntry(home, { entry: customEntry, source: 'cwd' }), false);
    assert.equal(isManagedNativeHostEntry(home, { entry: path.join(home, 'host', 'dist', 'cli.standalone.mjs'), source: 'env:ROKBOT_HOST_BIN' }), false);
    assert.equal(isManagedNativeHostEntry(home, { entry: path.join(home, 'host', 'dist', 'cli.standalone.mjs'), source: 'state' }), true);

    // Missing deps under custom ROKBOT_HOST_BIN must fail without calling npm.
    // Use an unused port so a locally running daemon on DEFAULT_NATIVE_PORT does not short-circuit startNativeHost.
    await assert.rejects(() => startNativeHost(home, { mode: 'native', port: 1 }), /不会在.*自动执行 npm install/);
    assert.throws(() => runNativeHostSubcommand(home, { mode: 'native' }, ['--help']), /不会在.*自动执行 npm install/);
    assert.throws(() => ensureNativeHostDeps(customEntry), /不会在.*自动执行 npm install/);
    assert.equal(readNpmCalls(fakeBin).length, 0);

    // Hoisted deps in parent workspace node_modules pass without calling npm.
    writeWorkingDepStubs(path.join(tmpRoot, 'user-workspace'));
    assert.equal(ensureNativeHostDeps(customEntry, { home, source: 'env:ROKBOT_HOST_BIN' }), false);
    assert.equal(readNpmCalls(fakeBin).length, 0);
  } finally {
    process.env.PATH = prevPath;
    if (prevHostBin === undefined) delete process.env.ROKBOT_HOST_BIN;
    else process.env.ROKBOT_HOST_BIN = prevHostBin;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('missing ws triggers repair inside managed bundle dir', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-missing-ws-'));
  const prevPath = process.env.PATH;
  let restoreExec = null;
  try {
    const home = path.join(tmpRoot, 'inst');
    const hostRoot = path.join(home, 'host');
    const entry = path.join(hostRoot, 'dist', 'cli.standalone.mjs');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, '// stub\n');
    fs.writeFileSync(path.join(hostRoot, 'package.json'), JSON.stringify({ name: '@rokbot/host', dependencies: { 'better-sqlite3': '^13.2.0', ws: '^8.23.2' } }));

    // better-sqlite3 works, ws is missing.
    writeWorkingDepStubs(hostRoot);
    fs.rmSync(path.join(hostRoot, 'node_modules', 'ws'), { recursive: true, force: true });

    const probe = probeNativeHostDeps(entry);
    assert.equal(probe.ok, false);
    assert.equal(probe.dep, 'ws');

    const fakeBin = path.join(tmpRoot, 'fake-bin');
    const fakeNode = makeFakeNodeDir(fakeBin);
    if (!fakeNode) return;
    restoreExec = withExecPath(fakeNode);
    process.env.PATH = `${path.join(tmpRoot, 'empty-path')}${path.delimiter}${prevPath || ''}`;

    assert.equal(ensureNativeHostDeps(entry, { home, source: 'instance' }), true);
    assert.equal(probeNativeHostDeps(entry).ok, true);
    const calls = readNpmCalls(fakeBin);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].argv, ['install', '--omit=dev', '--no-audit', '--no-fund']);
    assert.equal(fs.realpathSync(calls[0].cwd), fs.realpathSync(hostRoot));
  } finally {
    if (restoreExec) restoreExec();
    process.env.PATH = prevPath;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('broken better-sqlite3 native binding triggers install and rebuild repair in managed bundle dir', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-broken-sqlite-'));
  const prevPath = process.env.PATH;
  let restoreExec = null;
  try {
    const home = path.join(tmpRoot, 'inst');
    const hostRoot = path.join(home, 'host');
    const entry = path.join(hostRoot, 'dist', 'cli.standalone.mjs');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, '// stub\n');
    fs.writeFileSync(path.join(hostRoot, 'package.json'), JSON.stringify({ name: '@rokbot/host', dependencies: { 'better-sqlite3': '^13.2.0', ws: '^8.23.2' } }));

    // Simulate ABI mismatch / missing binding thrown when Database is constructed.
    writeWorkingDepStubs(hostRoot);
    fs.writeFileSync(
      path.join(hostRoot, 'node_modules', 'better-sqlite3', 'index.js'),
      "module.exports = class Database { constructor() { throw new Error('NODE_MODULE_VERSION mismatch'); } };\n",
    );

    const probe = probeNativeHostDeps(entry);
    assert.equal(probe.ok, false);
    assert.equal(probe.dep, 'better-sqlite3');
    assert.match(probe.reason, /NODE_MODULE_VERSION mismatch/);

    const fakeBin = path.join(tmpRoot, 'fake-bin');
    const fakeNode = makeFakeNodeDir(fakeBin, { fixOnRebuildOnly: true });
    if (!fakeNode) return;
    restoreExec = withExecPath(fakeNode);
    process.env.PATH = `${path.join(tmpRoot, 'empty-path')}${path.delimiter}${prevPath || ''}`;

    const progress = [];
    assert.equal(ensureNativeHostDeps(entry, { home, source: 'instance', onProgress: (m) => progress.push(m) }), true);
    assert.equal(probeNativeHostDeps(entry).ok, true);
    const calls = readNpmCalls(fakeBin);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].argv, ['install', '--omit=dev', '--no-audit', '--no-fund']);
    assert.deepEqual(calls[1].argv, ['rebuild', 'better-sqlite3']);
    assert.equal(fs.realpathSync(calls[0].cwd), fs.realpathSync(hostRoot));
    assert.equal(fs.realpathSync(calls[1].cwd), fs.realpathSync(hostRoot));
    assert.ok(progress.some((m) => /npm install/.test(m)));
    assert.ok(progress.some((m) => /npm rebuild better-sqlite3/.test(m)));
  } finally {
    if (restoreExec) restoreExec();
    process.env.PATH = prevPath;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('symlinked <home>/host or host-dist-active pointing to an unmanaged checkout is never modified', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-symlink-host-'));
  const prevPath = process.env.PATH;
  try {
    const home = path.join(tmpRoot, 'inst');
    const checkoutRoot = path.join(tmpRoot, 'user-checkout', 'packages', 'host');
    const checkoutEntry = path.join(checkoutRoot, 'dist', 'cli.standalone.mjs');
    const realModulesTarget = path.join(tmpRoot, 'workspace-modules');
    fs.mkdirSync(path.dirname(checkoutEntry), { recursive: true });
    fs.mkdirSync(realModulesTarget, { recursive: true });
    fs.writeFileSync(checkoutEntry, '// checkout stub\n');
    fs.writeFileSync(path.join(checkoutRoot, 'package.json'), JSON.stringify({ name: '@rokbot/host', dependencies: { 'better-sqlite3': '^13.2.0', ws: '^8.23.2' } }));
    // Symlinked node_modules inside the checkout (no deps installed) must NOT be unlinked.
    const checkoutModulesLink = path.join(checkoutRoot, 'node_modules');
    fs.symlinkSync(realModulesTarget, checkoutModulesLink, 'dir');

    // Symlink <home>/host -> user checkout.
    const hostLink = path.join(home, 'host');
    fs.mkdirSync(home, { recursive: true });
    fs.symlinkSync(checkoutRoot, hostLink, 'dir');

    // Symlink <home>/data/host-dist-active -> user checkout.
    const activeLink = path.join(home, 'data', 'host-dist-active');
    fs.mkdirSync(path.dirname(activeLink), { recursive: true });
    fs.symlinkSync(checkoutRoot, activeLink, 'dir');

    const hostLinkEntry = path.join(hostLink, 'dist', 'cli.standalone.mjs');
    const activeLinkEntry = path.join(activeLink, 'dist', 'cli.standalone.mjs');
    assert.equal(isManagedNativeHostEntry(home, { entry: hostLinkEntry, source: 'instance' }), false);
    assert.equal(isManagedNativeHostEntry(home, { entry: activeLinkEntry, source: 'self-updated' }), false);
    assert.equal(isManagedNativeHostEntry(home, { entry: checkoutEntry, source: 'state' }), false);

    // Also reject when <home>/data itself is a symlink escaping home.
    const outsideData = path.join(tmpRoot, 'outside-data');
    const outsideActive = path.join(outsideData, 'host-dist-active');
    fs.mkdirSync(outsideActive, { recursive: true });
    const home2 = path.join(tmpRoot, 'inst2');
    fs.mkdirSync(home2, { recursive: true });
    fs.symlinkSync(outsideData, path.join(home2, 'data'), 'dir');
    assert.equal(
      isManagedNativeHostEntry(home2, {
        entry: path.join(home2, 'data', 'host-dist-active', 'dist', 'cli.standalone.mjs'),
        source: 'self-updated',
      }),
      false,
    );

    const fakeBin = path.join(tmpRoot, 'fake-bin');
    writeFakeNpm(fakeBin);
    process.env.PATH = `${fakeBin}${path.delimiter}${prevPath || ''}`;

    assert.throws(
      () => ensureNativeHostDeps(hostLinkEntry, { home, source: 'instance' }),
      /不会在.*自动执行 npm install/,
    );
    assert.throws(
      () => ensureNativeHostDeps(activeLinkEntry, { home, source: 'self-updated' }),
      /不会在.*自动执行 npm install/,
    );
    assert.equal(fs.lstatSync(checkoutModulesLink).isSymbolicLink(), true);
    assert.equal(readNpmCalls(fakeBin).length, 0);
  } finally {
    process.env.PATH = prevPath;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('ws missing ESM wrapper.mjs is detected by probeNativeHostDeps and repaired in managed bundle dir', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-ws-esm-'));
  const prevPath = process.env.PATH;
  let restoreExec = null;
  try {
    const home = path.join(tmpRoot, 'inst');
    const hostRoot = path.join(home, 'host');
    const entry = path.join(hostRoot, 'dist', 'cli.standalone.mjs');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, '// stub\n');
    fs.writeFileSync(path.join(hostRoot, 'package.json'), JSON.stringify({ name: '@rokbot/host', dependencies: { 'better-sqlite3': '^13.2.0', ws: '^8.23.2' } }));

    // CJS require('ws') succeeds via index.js, but ESM import('ws') fails due to missing wrapper.mjs.
    writeWorkingDepStubs(hostRoot);
    fs.writeFileSync(
      path.join(hostRoot, 'node_modules', 'ws', 'package.json'),
      JSON.stringify({
        name: 'ws',
        main: 'index.js',
        exports: { '.': { import: './wrapper.mjs', require: './index.js' } },
      }),
    );

    const probe = probeNativeHostDeps(entry);
    assert.equal(probe.ok, false);
    assert.equal(probe.dep, 'ws');
    assert.match(probe.reason, /wrapper\.mjs/);

    const fakeBin = path.join(tmpRoot, 'fake-bin');
    const fakeNode = makeFakeNodeDir(fakeBin);
    if (!fakeNode) return;
    restoreExec = withExecPath(fakeNode);
    process.env.PATH = `${path.join(tmpRoot, 'empty-path')}${path.delimiter}${prevPath || ''}`;

    assert.equal(ensureNativeHostDeps(entry, { home, source: 'instance' }), true);
    assert.equal(probeNativeHostDeps(entry).ok, true);
    const calls = readNpmCalls(fakeBin);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].argv, ['install', '--omit=dev', '--no-audit', '--no-fund']);
    assert.equal(fs.realpathSync(calls[0].cwd), fs.realpathSync(hostRoot));
  } finally {
    if (restoreExec) restoreExec();
    process.env.PATH = prevPath;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('startNativeHost injects ROKBOT_PID_FILE pointing at host.pid', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-pidfile-env-'));
  try {
    const home = path.join(tmpRoot, 'inst');
    const hostRoot = path.join(home, 'host');
    const entry = path.join(hostRoot, 'dist', 'cli.standalone.mjs');
    const envDump = path.join(tmpRoot, 'pid-file-env.txt');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    writeWorkingDepStubs(hostRoot);
    fs.writeFileSync(
      entry,
      `
import fs from 'node:fs';
import http from 'node:http';
const args = process.argv.slice(2);
const get = (k) => args[args.indexOf(k) + 1];
fs.writeFileSync(${JSON.stringify(envDump)}, process.env.ROKBOT_PID_FILE || '');
const srv = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, initialized: true, version: '0.3.7', bootId: 'boot-test-1' }));
});
srv.listen(Number(get('--port')), get('--host'));
process.on('SIGTERM', () => srv.close(() => process.exit(0)));
`,
    );
    fs.writeFileSync(path.join(hostRoot, 'package.json'), JSON.stringify({ name: '@rokbot/host', type: 'module' }));
    const port = await freePort();
    writePrivateFile(
      path.join(home, '.env'),
      `HOST=127.0.0.1\nPORT=${port}\nROKBOT_LISTEN_ADDRESS=127.0.0.1\nROKBOT_PUBLIC_PORT=${port}\nROKBOT_PUBLIC_URL=http://127.0.0.1:${port}\nROKBOT_DATA_DIR=./data\nROKBOT_BOX_MODE=host\n`,
    );

    const r = await startNativeHost(home, { mode: 'native', port });
    assert.equal(r.alreadyRunning, false);
    assert.equal(fs.readFileSync(envDump, 'utf8'), pidFile(home));

    const stopped = await stopNativeHost(home);
    assert.equal(stopped.stopped, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('startNativeHost detects unmanaged live Host when host.pid is missing/stale without spawning duplicate', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-unmanaged-'));
  let srv = null;
  try {
    const home = path.join(tmpRoot, 'inst');
    const hostRoot = path.join(home, 'host');
    const entry = path.join(hostRoot, 'dist', 'cli.standalone.mjs');
    const spawnMarker = path.join(tmpRoot, 'spawned.txt');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    writeWorkingDepStubs(hostRoot);
    fs.writeFileSync(entry, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(spawnMarker)}, 'yes');\n`);
    fs.writeFileSync(path.join(hostRoot, 'package.json'), JSON.stringify({ name: '@rokbot/host', type: 'module' }));

    srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, initialized: true, version: '0.3.7', bootId: 'boot-live-99' }));
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    writePrivateFile(
      path.join(home, '.env'),
      `HOST=127.0.0.1\nPORT=${port}\nROKBOT_LISTEN_ADDRESS=127.0.0.1\nROKBOT_PUBLIC_PORT=${port}\nROKBOT_PUBLIC_URL=http://127.0.0.1:${port}\nROKBOT_DATA_DIR=./data\nROKBOT_BOX_MODE=host\n`,
    );
    writePrivateFile(pidFile(home), '999999\n');

    const r = await startNativeHost(home, { mode: 'native', port });
    assert.equal(r.alreadyRunning, true);
    assert.equal(r.pid, null);
    assert.equal(r.unmanaged, true);
    assert.equal(r.health?.bootId, 'boot-live-99');
    assert.equal(fs.existsSync(spawnMarker), false);
    assert.equal(fs.readFileSync(pidFile(home), 'utf8').trim(), '999999');
  } finally {
    if (srv) await new Promise((r) => srv.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('rokbot restart fails cleanly instead of fake success when unmanaged Host remains alive', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-restart-guard-'));
  let srv = null;
  const origWrite = process.stderr.write;
  const stderrChunks = [];
  try {
    const home = path.join(tmpRoot, 'inst');
    const hostRoot = path.join(home, 'host');
    const entry = path.join(hostRoot, 'dist', 'cli.standalone.mjs');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    writeWorkingDepStubs(hostRoot);
    fs.writeFileSync(entry, 'process.exit(1);\n');
    fs.writeFileSync(path.join(hostRoot, 'package.json'), JSON.stringify({ name: '@rokbot/host', type: 'module' }));

    srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, initialized: true, version: '0.3.7', bootId: 'boot-sticky-1' }));
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    writePrivateFile(
      path.join(home, '.env'),
      `HOST=127.0.0.1\nPORT=${port}\nROKBOT_LISTEN_ADDRESS=127.0.0.1\nROKBOT_PUBLIC_PORT=${port}\nROKBOT_PUBLIC_URL=http://127.0.0.1:${port}\nROKBOT_DATA_DIR=./data\nROKBOT_BOX_MODE=host\n`,
    );
    writePrivateFile(
      path.join(home, 'rokbot.json'),
      JSON.stringify({ mode: 'native', port, url: `http://127.0.0.1:${port}` }),
    );
    writePrivateFile(pidFile(home), '999999\n');

    process.stderr.write = (chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    };
    const code = await main(['restart', '--home', home]);
    assert.notEqual(code, 0);
    assert.match(stderrChunks.join(''), /仍在监听|未能完成重启/);
  } finally {
    process.stderr.write = origWrite;
    if (srv) await new Promise((r) => srv.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
