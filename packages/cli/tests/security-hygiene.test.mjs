import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { downloadHostBundle } from '../src/lib/host-runtime.mjs';
import { renderDockerCompose } from '../src/lib/state.mjs';
import { openBrowser } from '../src/lib/util.mjs';
import { downloadTailcatBinary, tailcatReleaseAssetName, validateZipArchiveSafe } from '../src/tailcat/manager.mjs';
import { runTui } from '../src/tui/app.mjs';

function buildMinimalZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.from(entry.data ?? '', 'utf8');

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, dataBuf);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(entry.versionMadeBy ?? (3 << 8) | 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(dataBuf.length, 20);
    cd.writeUInt32LE(dataBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(entry.externalAttr ?? 0, 38);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += 30 + nameBuf.length + dataBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('downloadTailcatBinary validates releaseTag strictly and fails closed without SHA256SUMS.txt', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-sec-tc-'));
  const assetName = tailcatReleaseAssetName('linux', 'x64');
  const fakeTarGz = zlib.gzipSync(Buffer.alloc(1024, 0));

  for (const badTag of ['../evil', 'v1.0/../../etc', 'v1.0?x=1', 'v1 0', '..']) {
    await assert.rejects(
      () =>
        downloadTailcatBinary({
          dir: tmpRoot,
          releaseTag: badTag,
          platform: 'linux',
          arch: 'x64',
          fetchImpl: async () => new Response(fakeTarGz, { status: 200 }),
        }),
      /无效的 releaseTag/,
    );
  }

  // Fails closed when SHA256SUMS.txt returns 404
  await assert.rejects(
    () =>
      downloadTailcatBinary({
        dir: tmpRoot,
        releaseBaseUrl: 'https://example.test/releases/v1',
        platform: 'linux',
        arch: 'x64',
        fetchImpl: async (url) => {
          if (String(url).endsWith('/SHA256SUMS.txt')) {
            return new Response('Not Found', { status: 404 });
          }
          return new Response(fakeTarGz, { status: 200 });
        },
      }),
    /SHA256SUMS\.txt/,
  );

  // Fails closed when SHA256SUMS.txt fetch throws network error
  await assert.rejects(
    () =>
      downloadTailcatBinary({
        dir: tmpRoot,
        releaseBaseUrl: 'https://example.test/releases/v1',
        platform: 'linux',
        arch: 'x64',
        fetchImpl: async (url) => {
          if (String(url).endsWith('/SHA256SUMS.txt')) {
            throw new Error('network error');
          }
          return new Response(fakeTarGz, { status: 200 });
        },
      }),
    /SHA256SUMS\.txt/,
  );

  // Fails closed when SHA256SUMS.txt is missing the target asset
  await assert.rejects(
    () =>
      downloadTailcatBinary({
        dir: tmpRoot,
        releaseBaseUrl: 'https://example.test/releases/v1',
        platform: 'linux',
        arch: 'x64',
        fetchImpl: async (url) => {
          if (String(url).endsWith('/SHA256SUMS.txt')) {
            return new Response(`${'a'.repeat(64)}  other-asset.tar.gz\n`, { status: 200 });
          }
          return new Response(fakeTarGz, { status: 200 });
        },
      }),
    new RegExp(`尚未包含 ${assetName}`),
  );

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('validateZipArchiveSafe and downloadTailcatBinary reject Zip Slip, leading slash, backslash, and symlink escapes', async () => {
  const destDir = '/tmp/rokbot-zip-test';

  assert.throws(
    () => validateZipArchiveSafe(buildMinimalZip([{ name: '../escape.exe', data: 'x' }]), destDir),
    /路径穿越/,
  );
  assert.throws(
    () => validateZipArchiveSafe(buildMinimalZip([{ name: '/etc/passwd', data: 'x' }]), destDir),
    /不安全路径/,
  );
  assert.throws(
    () => validateZipArchiveSafe(buildMinimalZip([{ name: 'sub\\rokbot-tailcat.exe', data: 'x' }]), destDir),
    /不安全路径/,
  );
  assert.throws(
    () => validateZipArchiveSafe(buildMinimalZip([{ name: 'C:/rokbot-tailcat.exe', data: 'x' }]), destDir),
    /不安全路径/,
  );
  assert.throws(
    () =>
      validateZipArchiveSafe(
        buildMinimalZip([{ name: 'rokbot-tailcat.exe', data: '/etc/passwd', externalAttr: (0o120777 << 16) >>> 0 }]),
        destDir,
      ),
    /符号链接/,
  );
  assert.throws(
    () =>
      validateZipArchiveSafe(
        buildMinimalZip([{ name: 'rokbot-tailcat.exe', data: 'target', versionMadeBy: (10 << 8) | 20, externalAttr: 0x400 }]),
        destDir,
      ),
    /重解析点/,
  );

  // Clean archive validates properly
  assert.deepEqual(
    validateZipArchiveSafe(buildMinimalZip([{ name: 'bin/rokbot-tailcat.exe', data: 'MZ' }]), destDir),
    ['bin/rokbot-tailcat.exe'],
  );

  // End-to-end downloadTailcatBinary rejects malicious zip even with matching SHA-256
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-zip-dl-'));
  const evilZip = buildMinimalZip([{ name: '../../evil.exe', data: 'pwn' }]);
  const evilSha = crypto.createHash('sha256').update(evilZip).digest('hex');
  const winAsset = tailcatReleaseAssetName('win32', 'x64');
  try {
    await assert.rejects(
      () =>
        downloadTailcatBinary({
          dir: tmpRoot,
          releaseBaseUrl: 'https://example.test/releases/v1',
          platform: 'win32',
          arch: 'x64',
          fetchImpl: async (url) => {
            if (String(url).endsWith('/SHA256SUMS.txt')) {
              return new Response(`${evilSha}  ${winAsset}\n`, { status: 200 });
            }
            return new Response(evilZip, { status: 200 });
          },
        }),
      /路径穿越/,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('openBrowser validates http(s) scheme and safely escapes Windows URLs without cmd.exe metacharacters', () => {
  const calls = [];
  const fakeSpawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { on() {}, unref() {} };
  };

  assert.equal(openBrowser('', { spawnImpl: fakeSpawn }), false);
  assert.equal(openBrowser('file:///etc/passwd', { spawnImpl: fakeSpawn }), false);
  assert.equal(openBrowser('javascript:alert(1)', { spawnImpl: fakeSpawn }), false);
  assert.equal(openBrowser('https://example.com/\nwhoami', { spawnImpl: fakeSpawn }), false);
  assert.equal(calls.length, 0);

  // Windows uses PowerShell Start-Process with single-quoted literal (no cmd.exe)
  const dangerousWinUrl = "https://rokbot.test/cb?a=1&b=2|calc^foo'bar";
  assert.equal(openBrowser(dangerousWinUrl, { platform: 'win32', spawnImpl: fakeSpawn }), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'powershell');
  assert.equal(calls[0].args[0], '-NoProfile');
  assert.equal(calls[0].args[1], '-NonInteractive');
  assert.equal(calls[0].args[2], '-Command');
  assert.equal(
    calls[0].args[3],
    "Start-Process -FilePath 'https://rokbot.test/cb?a=1&b=2|calc^foo%27bar'",
  );

  // macOS & Linux pass normalized URL directly
  assert.equal(openBrowser('http://127.0.0.1:18990/admin/', { platform: 'darwin', spawnImpl: fakeSpawn }), true);
  assert.deepEqual(calls[1].cmd, 'open');
  assert.deepEqual(calls[1].args, ['http://127.0.0.1:18990/admin/']);

  assert.equal(openBrowser('http://127.0.0.1:18990/admin/', { platform: 'linux', spawnImpl: fakeSpawn }), true);
  assert.deepEqual(calls[2].cmd, 'xdg-open');
  assert.deepEqual(calls[2].args, ['http://127.0.0.1:18990/admin/']);
});

test('renderDockerCompose validates tailcatPublicDir against control/newline chars and YAML-quotes cleanly', () => {
  assert.throws(
    () => renderDockerCompose({ tailcatPublicDir: '/tmp/tc\n    privileged: true' }),
    /控制字符/,
  );
  assert.throws(
    () => renderDockerCompose({ tailcatPublicDir: '/tmp/tc\r\n' }),
    /控制字符/,
  );

  const compose = renderDockerCompose({
    tailcatPublicDir: 'C:\\Users\\Alice "Dev"\\tailcat\\public',
  });
  assert.match(
    compose,
    /- "C:\\\\Users\\\\Alice \\"Dev\\"\\\\tailcat\\\\public:\/tailcat-public:ro"/,
  );
});

test('runTui registers SIGINT/SIGTERM cleanup handlers that restore terminal and pause stdin', async () => {
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const origWrite = process.stdout.write.bind(process.stdout);
  const origPause = process.stdin.pause.bind(process.stdin);
  const origResume = process.stdin.resume.bind(process.stdin);
  const origSetRawMode = process.stdin.setRawMode;
  const origIsTTY = process.stdin.isTTY;

  let outBuf = '';
  let pauseCount = 0;
  const rawModeCalls = [];

  process.stdout.write = (chunk, ...rest) => {
    const s = String(chunk);
    outBuf += s;
    if (
      s.includes('\x1b[?1049') ||
      s.includes('\x1b[?25') ||
      s.includes('\x1b[2J') ||
      s.includes('\x1b[H') ||
      s.includes('\x1b[K')
    ) {
      return true;
    }
    return origWrite(chunk, ...rest);
  };
  process.stdin.pause = () => {
    pauseCount += 1;
    return process.stdin;
  };
  process.stdin.resume = () => process.stdin;
  Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  process.stdin.setRawMode = (mode) => {
    rawModeCalls.push(mode);
    return process.stdin;
  };

  try {
    const signalTarget = new EventEmitter();
    assert.equal(signalTarget.listenerCount('SIGINT'), 0);
    assert.equal(signalTarget.listenerCount('SIGTERM'), 0);

    const tuiPromise = runTui({ urlFlag: `http://127.0.0.1:${port}`, signalTarget });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(signalTarget.listenerCount('SIGINT'), 1);
    assert.equal(signalTarget.listenerCount('SIGTERM'), 1);

    signalTarget.emit('SIGINT');
    const exitCode = await tuiPromise;
    assert.equal(exitCode, 130);
    assert.equal(signalTarget.listenerCount('SIGINT'), 0);
    assert.equal(signalTarget.listenerCount('SIGTERM'), 0);
    assert.deepEqual(rawModeCalls, [true, false]);
    assert.ok(pauseCount >= 1);
    assert.ok(outBuf.includes('\x1b[?1049h'));
    assert.ok(outBuf.includes('\x1b[?25h\x1b[?1049l'));

    // Verify SIGTERM also triggers cleanup cleanly
    outBuf = '';
    pauseCount = 0;
    rawModeCalls.length = 0;
    const tuiPromise2 = runTui({ urlFlag: `http://127.0.0.1:${port}`, signalTarget });
    await new Promise((r) => setTimeout(r, 20));
    signalTarget.emit('SIGTERM');
    const exitCode2 = await tuiPromise2;
    assert.equal(exitCode2, 143);
    assert.equal(signalTarget.listenerCount('SIGINT'), 0);
    assert.equal(signalTarget.listenerCount('SIGTERM'), 0);
    assert.deepEqual(rawModeCalls, [true, false]);
    assert.ok(pauseCount >= 1);
    assert.ok(outBuf.includes('\x1b[?25h\x1b[?1049l'));
  } finally {
    process.stdout.write = origWrite;
    process.stdin.pause = origPause;
    process.stdin.resume = origResume;
    process.stdin.setRawMode = origSetRawMode;
    Object.defineProperty(process.stdin, 'isTTY', { value: origIsTTY, configurable: true });
    await new Promise((r) => srv.close(r));
  }
});

function buildMinimalTarGz(files) {
  const chunks = [];
  for (const { name, content } of files) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const hdr = Buffer.alloc(512, 0);
    hdr.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8');
    hdr.write('0000644\0', 100, 8, 'ascii');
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

test('downloadHostBundle enforces HTTPS and fail-closed SHA-256 verification', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-host-dl-sec-'));
  const archive = buildMinimalTarGz([
    { name: 'package.json', content: JSON.stringify({ name: '@rokbot/host', version: '0.4.0', dependencies: {} }) },
    { name: 'dist/cli.standalone.mjs', content: '// host entry\n' },
  ]);
  const validSha = crypto.createHash('sha256').update(archive).digest('hex');

  try {
    // 1. Missing sha256 fails closed without downloading tarball
    let tarballFetched = false;
    await assert.rejects(
      () =>
        downloadHostBundle(path.join(tmpRoot, 'missing-sha'), {
          updatesUrl: 'https://updates.example.test',
          fetchImpl: async (url) => {
            if (String(url).endsWith('/host.json')) {
              return new Response(
                JSON.stringify({ version: '0.4.0', downloadUrl: 'https://cdn.example.test/host.tar.gz' }),
                { status: 200 },
              );
            }
            tarballFetched = true;
            return new Response(archive, { status: 200 });
          },
        }),
      /sha256/i,
    );
    assert.equal(tarballFetched, false);

    // 2. Invalid non-64-hex sha256 fails closed
    for (const badSha of ['abc', 'z'.repeat(64), validSha.slice(0, 63)]) {
      await assert.rejects(
        () =>
          downloadHostBundle(path.join(tmpRoot, 'bad-sha'), {
            updatesUrl: 'https://updates.example.test',
            fetchImpl: async () =>
              new Response(
                JSON.stringify({
                  version: '0.4.0',
                  downloadUrl: 'https://cdn.example.test/host.tar.gz',
                  sha256: badSha,
                }),
                { status: 200 },
              ),
          }),
        /sha256/i,
      );
    }

    // 3. Non-HTTPS remote downloadUrl is rejected (ftp:, file:, remote http:)
    for (const badUrl of [
      'http://cdn.example.test/host.tar.gz',
      'ftp://cdn.example.test/host.tar.gz',
      'file:///tmp/host.tar.gz',
    ]) {
      await assert.rejects(
        () =>
          downloadHostBundle(path.join(tmpRoot, 'bad-url'), {
            updatesUrl: 'https://updates.example.test',
            fetchImpl: async () =>
              new Response(
                JSON.stringify({
                  version: '0.4.0',
                  downloadUrl: badUrl,
                  sha256: validSha,
                }),
                { status: 200 },
              ),
          }),
        /HTTPS/,
      );
    }

    // 4. Checksum mismatch fails closed and leaves no host artifacts behind
    const mismatchHome = path.join(tmpRoot, 'mismatch');
    await assert.rejects(
      () =>
        downloadHostBundle(mismatchHome, {
          updatesUrl: 'https://updates.example.test',
          fetchImpl: async (url) => {
            if (String(url).endsWith('/host.json')) {
              return new Response(
                JSON.stringify({
                  version: '0.4.0',
                  downloadUrl: 'https://cdn.example.test/host.tar.gz',
                  sha256: validSha.replace(/^./, validSha[0] === 'a' ? 'b' : 'a'),
                }),
                { status: 200 },
              );
            }
            return new Response(archive, { status: 200 });
          },
        }),
      /SHA-256 校验失败/,
    );
    assert.equal(fs.existsSync(path.join(mismatchHome, 'host')), false);

    // 5. Valid HTTPS downloadUrl with uppercase SHA-256 succeeds (case-normalized)
    const okHome = path.join(tmpRoot, 'ok-https');
    const res = await downloadHostBundle(okHome, {
      updatesUrl: 'https://updates.example.test',
      fetchImpl: async (url) => {
        if (String(url).endsWith('/host.json')) {
          return new Response(
            JSON.stringify({
              version: '0.4.0',
              downloadUrl: 'https://cdn.example.test/host.tar.gz',
              sha256: validSha.toUpperCase(),
            }),
            { status: 200 },
          );
        }
        return new Response(archive, { status: 200 });
      },
    });
    assert.equal(res.version, '0.4.0');
    assert.equal(res.sha256, validSha);
    assert.equal(fs.existsSync(res.entry), true);

    // 6. Loopback http://localhost and http://[::1] are allowed when sha256 matches
    for (const loopbackUrl of ['http://localhost:18990/host.tar.gz', 'http://[::1]:18990/host.tar.gz']) {
      const lbHome = path.join(tmpRoot, `lb-${loopbackUrl.includes('localhost') ? 'lh' : 'v6'}`);
      const lbRes = await downloadHostBundle(lbHome, {
        updatesUrl: 'http://localhost:18990',
        fetchImpl: async (url) => {
          if (String(url).endsWith('/host.json')) {
            return new Response(
              JSON.stringify({
                version: '0.4.0',
                downloadUrl: loopbackUrl,
                sha256: validSha,
              }),
              { status: 200 },
            );
          }
          return new Response(archive, { status: 200 });
        },
      });
      assert.equal(lbRes.sha256, validSha);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
