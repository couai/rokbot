import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { startNativeHost, stopNativeHost } from '../src/lib/host-runtime.mjs';
import { writePrivateFile } from '../src/lib/util.mjs';
import { downloadTailcatBinary, tailcatReleaseAssetName } from '../src/tailcat/manager.mjs';

function makeTarHeader({
  name,
  prefix = '',
  size = 0,
  mode = 0o644,
  typeFlag = '0',
  linkName = '',
}) {
  const hdr = Buffer.alloc(512, 0);
  Buffer.from(name, 'utf8').copy(hdr, 0, 0, 100);
  hdr.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
  hdr.write('0000000\0', 108, 8, 'ascii');
  hdr.write('0000000\0', 116, 8, 'ascii');
  hdr.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  hdr.write('00000000000\0', 136, 12, 'ascii');
  hdr.fill(0x20, 148, 156);
  hdr[156] = typeFlag.charCodeAt(0);
  if (linkName) {
    Buffer.from(linkName, 'utf8').copy(hdr, 157, 0, 100);
  }
  hdr.write('ustar\0', 257, 6, 'ascii');
  hdr.write('00', 263, 2, 'ascii');
  if (prefix) {
    Buffer.from(prefix, 'utf8').copy(hdr, 345, 0, 155);
  }
  let chksum = 0;
  for (let i = 0; i < 512; i += 1) chksum += hdr[i];
  hdr.write(`${chksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return hdr;
}

function buildPaxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  const bodyBytes = Buffer.byteLength(body, 'utf8');
  let len = bodyBytes + String(bodyBytes).length;
  while (true) {
    const total = bodyBytes + String(len).length;
    if (total === len) break;
    len = total;
  }
  return Buffer.from(`${len}${body}`, 'utf8');
}

function buildTarGz(entries) {
  const chunks = [];
  for (const entry of entries) {
    const buf = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content ?? '', 'utf8');
    const typeFlag = entry.typeFlag ?? '0';
    const size = typeFlag === '5' ? 0 : buf.length;
    const hdr = makeTarHeader({
      name: entry.name,
      prefix: entry.prefix ?? '',
      size,
      mode: entry.mode ?? (typeFlag === '5' ? 0o755 : 0o644),
      typeFlag,
      linkName: entry.linkName ?? '',
    });
    chunks.push(hdr);
    if (buf.length > 0) {
      const padLen = (512 - (buf.length % 512)) % 512;
      chunks.push(buf, Buffer.alloc(padLen, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks));
}

function writeWorkingDepStubs(hostRoot) {
  const bsDir = path.join(hostRoot, 'node_modules', 'better-sqlite3');
  const wsDir = path.join(hostRoot, 'node_modules', 'ws');
  fs.mkdirSync(bsDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(
    path.join(bsDir, 'package.json'),
    JSON.stringify({ name: 'better-sqlite3', version: '11.0.0', main: 'index.js' }),
  );
  fs.writeFileSync(
    path.join(bsDir, 'index.js'),
    'module.exports = function Database() { return { close() {} }; };\n',
  );
  fs.writeFileSync(
    path.join(wsDir, 'package.json'),
    JSON.stringify({ name: 'ws', version: '8.18.0', main: 'index.js' }),
  );
  fs.writeFileSync(path.join(wsDir, 'index.js'), 'module.exports = class WebSocket {};\n');
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

function makeMockTailcatFetch(archiveBuf, assetName) {
  const sha = crypto.createHash('sha256').update(archiveBuf).digest('hex');
  return async (url) => {
    if (String(url).endsWith('/SHA256SUMS.txt')) {
      return new Response(`${sha}  ${assetName}\n`, { status: 200 });
    }
    if (String(url).endsWith(`/${assetName}`)) {
      return new Response(archiveBuf, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
}

test('startNativeHost expands ~ in ROKBOT_DATA_DIR consistently with resolveDataDir', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w61-home-'));
  const prevHome = process.env.HOME;
  try {
    const fakeUserHome = path.join(tmpRoot, 'user-home');
    fs.mkdirSync(fakeUserHome, { recursive: true });
    process.env.HOME = fakeUserHome;

    const instHome = path.join(tmpRoot, 'inst');
    const hostRoot = path.join(instHome, 'host');
    const entry = path.join(hostRoot, 'dist', 'cli.standalone.mjs');
    const argsDump = path.join(tmpRoot, 'spawn-args.json');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    writeWorkingDepStubs(hostRoot);
    fs.writeFileSync(
      entry,
      `
import fs from 'node:fs';
import http from 'node:http';
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(argsDump)}, JSON.stringify({ args, envDataDir: process.env.ROKBOT_DATA_DIR }));
const get = (k) => args[args.indexOf(k) + 1];
const srv = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, initialized: true }));
});
srv.listen(Number(get('--port')), get('--host'));
process.on('SIGTERM', () => srv.close(() => process.exit(0)));
`,
    );
    fs.writeFileSync(path.join(hostRoot, 'package.json'), JSON.stringify({ name: '@rokbot/host', type: 'module' }));
    const port = await freePort();
    writePrivateFile(
      path.join(instHome, '.env'),
      `HOST=127.0.0.1\nPORT=${port}\nROKBOT_LISTEN_ADDRESS=127.0.0.1\nROKBOT_PUBLIC_PORT=${port}\nROKBOT_PUBLIC_URL=http://127.0.0.1:${port}\nROKBOT_DATA_DIR=~/custom-wave61-data\nROKBOT_BOX_MODE=host\n`,
    );

    const res = await startNativeHost(instHome, { mode: 'native', port });
    assert.equal(res.alreadyRunning, false);

    const expectedDataDir = path.join(fakeUserHome, 'custom-wave61-data');
    assert.equal(fs.existsSync(expectedDataDir), true);
    assert.equal(fs.existsSync(path.join(instHome, '~')), false);

    const captured = JSON.parse(fs.readFileSync(argsDump, 'utf8'));
    const dataFlagIdx = captured.args.indexOf('--data');
    assert.notEqual(dataFlagIdx, -1);
    assert.equal(captured.args[dataFlagIdx + 1], expectedDataDir);
    assert.equal(captured.envDataDir, expectedDataDir);

    const stopped = await stopNativeHost(instHome);
    assert.equal(stopped.stopped, true);
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('downloadTailcatBinary reuses shared extractTarGzSafe (PAX/L headers and symlink/hardlink/traversal rejection)', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w61-tc-tar-'));
  const assetName = tailcatReleaseAssetName('linux', 'x64');
  assert.equal(assetName, 'rokbot-tailcat-linux-amd64.tar.gz');

  try {
    // 1. Valid PAX extended header pointing to nested rokbot-tailcat binary
    const binContent = Buffer.from('#!/bin/sh\necho pax-ok\n', 'utf8');
    const paxArchive = buildTarGz([
      {
        name: 'PaxHeaders/placeholder',
        typeFlag: 'x',
        content: buildPaxRecord('path', 'dist/bin/rokbot-tailcat'),
      },
      {
        name: 'placeholder',
        typeFlag: '0',
        mode: 0o755,
        content: binContent,
      },
    ]);
    const paxDir = path.join(tmpRoot, 'tc-pax');
    const paxRes = await downloadTailcatBinary({
      dir: paxDir,
      releaseBaseUrl: 'https://updates.example.test/tailcat',
      platform: 'linux',
      arch: 'x64',
      fetchImpl: makeMockTailcatFetch(paxArchive, assetName),
    });
    assert.equal(paxRes.ok, true);
    assert.equal(fs.readFileSync(paxRes.binaryPath, 'utf8'), binContent.toString('utf8'));
    if (process.platform !== 'win32') {
      assert.ok((fs.statSync(paxRes.binaryPath).mode & 0o111) !== 0);
    }

    // 2. Rejects symlink entry even with matching SHA-256
    const symlinkArchive = buildTarGz([
      { name: 'rokbot-tailcat', typeFlag: '2', linkName: '/etc/passwd' },
    ]);
    await assert.rejects(
      () =>
        downloadTailcatBinary({
          dir: path.join(tmpRoot, 'tc-sym'),
          releaseBaseUrl: 'https://updates.example.test/tailcat',
          platform: 'linux',
          arch: 'x64',
          fetchImpl: makeMockTailcatFetch(symlinkArchive, assetName),
        }),
      /符号链接/,
    );

    // 3. Rejects hardlink entry even with matching SHA-256
    const hardlinkArchive = buildTarGz([
      { name: 'rokbot-tailcat', typeFlag: '1', linkName: 'other' },
    ]);
    await assert.rejects(
      () =>
        downloadTailcatBinary({
          dir: path.join(tmpRoot, 'tc-hard'),
          releaseBaseUrl: 'https://updates.example.test/tailcat',
          platform: 'linux',
          arch: 'x64',
          fetchImpl: makeMockTailcatFetch(hardlinkArchive, assetName),
        }),
      /硬链接/,
    );

    // 4. Rejects PAX path traversal even with matching SHA-256
    const paxTravArchive = buildTarGz([
      {
        name: 'PaxHeaders/evil',
        typeFlag: 'x',
        content: buildPaxRecord('path', '../rokbot-tailcat'),
      },
      {
        name: 'rokbot-tailcat',
        typeFlag: '0',
        content: binContent,
      },
    ]);
    await assert.rejects(
      () =>
        downloadTailcatBinary({
          dir: path.join(tmpRoot, 'tc-trav'),
          releaseBaseUrl: 'https://updates.example.test/tailcat',
          platform: 'linux',
          arch: 'x64',
          fetchImpl: makeMockTailcatFetch(paxTravArchive, assetName),
        }),
      /路径穿越/,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
