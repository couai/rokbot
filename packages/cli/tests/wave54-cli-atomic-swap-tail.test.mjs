import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import zlib from 'node:zlib';
import { downloadHostBundle, tailFile } from '../src/lib/host-runtime.mjs';
import {
  detectLocalMcpClients,
  installLocalMcpClient,
  stripJsonc,
  tomlEscape,
} from '../src/mcp/manager.mjs';

function makeTarHeader({ name, size = 0, mode = 0o644, typeFlag = '0' }) {
  const hdr = Buffer.alloc(512, 0);
  Buffer.from(name, 'utf8').copy(hdr, 0, 0, 100);
  hdr.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
  hdr.write('0000000\0', 108, 8, 'ascii');
  hdr.write('0000000\0', 116, 8, 'ascii');
  hdr.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  hdr.write('00000000000\0', 136, 12, 'ascii');
  hdr.fill(0x20, 148, 156);
  hdr[156] = typeFlag.charCodeAt(0);
  hdr.write('ustar\0', 257, 6, 'ascii');
  hdr.write('00', 263, 2, 'ascii');
  let chksum = 0;
  for (let i = 0; i < 512; i += 1) chksum += hdr[i];
  hdr.write(`${chksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return hdr;
}

function buildTarGz(entries) {
  const chunks = [];
  for (const entry of entries) {
    const buf = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content ?? '', 'utf8');
    const hdr = makeTarHeader({
      name: entry.name,
      size: buf.length,
      mode: entry.mode ?? 0o644,
      typeFlag: entry.typeFlag ?? '0',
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

function makeMockBundleFetch(archive, version = '0.9.0') {
  const sha256 = crypto.createHash('sha256').update(archive).digest('hex');
  return async (url) => {
    if (String(url).endsWith('/host.json')) {
      return new Response(
        JSON.stringify({
          version,
          downloadUrl: 'https://cdn.example.test/host.tar.gz',
          sha256,
        }),
        { status: 200 },
      );
    }
    return new Response(archive, { status: 200 });
  };
}

test('downloadHostBundle stages replacement and rolls back hostDir (including node_modules) on swap failure', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w54-swap-rollback-'));
  try {
    const home = path.join(tmpRoot, 'inst');
    const hostDir = path.join(home, 'host');
    const origEntry = path.join(hostDir, 'dist', 'cli.standalone.mjs');
    const origModMarker = path.join(hostDir, 'node_modules', 'kept-pkg', 'index.js');
    fs.mkdirSync(path.dirname(origEntry), { recursive: true });
    fs.mkdirSync(path.dirname(origModMarker), { recursive: true });
    fs.writeFileSync(origEntry, '// v1 original host\n', 'utf8');
    fs.writeFileSync(
      path.join(hostDir, 'package.json'),
      JSON.stringify({ name: '@rokbot/host', version: '0.8.0', dependencies: { 'kept-pkg': '^1.0.0' } }),
      'utf8',
    );
    fs.writeFileSync(path.join(hostDir, '.rokbot-installed.json'), '{"version":"0.8.0"}\n', 'utf8');
    fs.writeFileSync(origModMarker, 'module.exports = "v1-mod";\n', 'utf8');

    const newArchive = buildTarGz([
      {
        name: 'package.json',
        content: JSON.stringify({ name: '@rokbot/host', version: '0.9.0', dependencies: { 'kept-pkg': '^1.0.0' } }),
      },
      { name: 'dist/cli.standalone.mjs', content: '// v2 broken swap\n' },
    ]);

    // 1. Direct renameSync failure on stagedDir -> hostDir restores backupDir -> hostDir + node_modules
    const origRenameSync = fs.renameSync;
    fs.renameSync = (src, dst) => {
      if (String(dst) === hostDir && path.basename(String(src)).startsWith('.host-staged-')) {
        throw Object.assign(new Error('EACCES: simulated swap failure'), { code: 'EACCES' });
      }
      return origRenameSync(src, dst);
    };
    try {
      await assert.rejects(
        () =>
          downloadHostBundle(home, {
            updatesUrl: 'https://updates.example.test',
            fetchImpl: makeMockBundleFetch(newArchive, '0.9.0'),
          }),
        /simulated swap failure/,
      );
    } finally {
      fs.renameSync = origRenameSync;
    }

    assert.equal(fs.readFileSync(origEntry, 'utf8'), '// v1 original host\n');
    assert.equal(fs.readFileSync(origModMarker, 'utf8'), 'module.exports = "v1-mod";\n');
    assert.equal(fs.readFileSync(path.join(hostDir, '.rokbot-installed.json'), 'utf8'), '{"version":"0.8.0"}\n');
    assert.deepEqual(
      fs.readdirSync(home).filter((n) => n.startsWith('host.prev-') || n.startsWith('.host-')),
      [],
    );

    // 2. EXDEV fallback failure mid-cpSync cleans partial hostDir and restores backupDir via EXDEV fallback too
    const origCpSync = fs.cpSync;
    fs.renameSync = (src, dst) => {
      if (String(dst) === hostDir) {
        throw Object.assign(new Error('EXDEV: cross-device'), { code: 'EXDEV' });
      }
      return origRenameSync(src, dst);
    };
    fs.cpSync = (src, dst, opts) => {
      if (String(dst) === hostDir && path.basename(String(src)).startsWith('.host-staged-')) {
        fs.writeFileSync(path.join(dst, 'partial.txt'), 'corrupt-partial', 'utf8');
        throw Object.assign(new Error('ENOSPC: simulated cpSync failure'), { code: 'ENOSPC' });
      }
      return origCpSync(src, dst, opts);
    };
    try {
      await assert.rejects(
        () =>
          downloadHostBundle(home, {
            updatesUrl: 'https://updates.example.test',
            fetchImpl: makeMockBundleFetch(newArchive, '0.9.0'),
          }),
        /simulated cpSync failure/,
      );
    } finally {
      fs.renameSync = origRenameSync;
      fs.cpSync = origCpSync;
    }

    assert.equal(fs.existsSync(path.join(hostDir, 'partial.txt')), false);
    assert.equal(fs.readFileSync(origEntry, 'utf8'), '// v1 original host\n');
    assert.equal(fs.readFileSync(origModMarker, 'utf8'), 'module.exports = "v1-mod";\n');
    assert.deepEqual(
      fs.readdirSync(home).filter((n) => n.startsWith('host.prev-') || n.startsWith('.host-')),
      [],
    );

    // 3. Successful upgrade removes backupDir and temp dirs while keeping node_modules
    const okRes = await downloadHostBundle(home, {
      updatesUrl: 'https://updates.example.test',
      fetchImpl: makeMockBundleFetch(newArchive, '0.9.0'),
    });
    assert.equal(okRes.version, '0.9.0');
    assert.equal(fs.readFileSync(origEntry, 'utf8'), '// v2 broken swap\n');
    assert.equal(fs.readFileSync(origModMarker, 'utf8'), 'module.exports = "v1-mod";\n');
    const meta = JSON.parse(fs.readFileSync(path.join(hostDir, '.rokbot-installed.json'), 'utf8'));
    assert.equal(meta.version, '0.9.0');
    assert.deepEqual(
      fs.readdirSync(home).filter((n) => n.startsWith('host.prev-') || n.startsWith('.host-')),
      [],
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('tailFile reads large files in bounded reverse chunks, handles UTF-8 boundaries, and preserves --follow offset', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w54-tail-'));
  try {
    // 1. Large log (~512 KiB): verify bounded reverse reads do NOT read entire file
    const largePath = path.join(tmpRoot, 'large.log');
    const lineCount = 5000;
    const lines = [];
    for (let i = 0; i < lineCount; i += 1) {
      lines.push(`line-${String(i).padStart(5, '0')}-${'x'.repeat(90)}`);
    }
    fs.writeFileSync(largePath, `${lines.join('\n')}\n`, 'utf8');
    const fileSize = fs.statSync(largePath).size;
    assert.ok(fileSize > 450 * 1024);

    let bytesReadTotal = 0;
    const origOpen = fsp.open;
    fsp.open = async (...args) => {
      const fh = await origOpen(...args);
      const origRead = fh.read.bind(fh);
      fh.read = async (...rArgs) => {
        const res = await origRead(...rArgs);
        bytesReadTotal += res.bytesRead;
        return res;
      };
      return fh;
    };

    const out1 = new PassThrough();
    let captured1 = '';
    out1.on('data', (c) => { captured1 += c.toString('utf8'); });
    try {
      await tailFile(largePath, { tail: 5, stdout: out1 });
    } finally {
      fsp.open = origOpen;
    }

    assert.equal(captured1, `${lines.slice(-5).join('\n')}\n`);
    assert.ok(bytesReadTotal <= 64 * 1024, `expected bounded read <= 64 KiB, got ${bytesReadTotal}`);

    // 2. Multi-byte UTF-8 characters spanning chunk boundaries (using 17-byte chunks and 64 KiB boundary)
    const utf8Path = path.join(tmpRoot, 'utf8.log');
    const utf8LineA = `旧行-${'中'.repeat(30)}`;
    const utf8LineB = `边界-${'🚀'.repeat(12)}-${'文'.repeat(25)}-end`;
    const utf8LineC = `最后一行-éñç-🎉`;
    fs.writeFileSync(utf8Path, `${utf8LineA}\n${utf8LineB}\n${utf8LineC}\n`, 'utf8');

    const outUtf8 = new PassThrough();
    let capturedUtf8 = '';
    outUtf8.on('data', (c) => { capturedUtf8 += c.toString('utf8'); });
    await tailFile(utf8Path, { tail: 2, chunkSize: 17, stdout: outUtf8 });
    assert.equal(capturedUtf8.includes('\uFFFD'), false);
    assert.equal(capturedUtf8, `${utf8LineB}\n${utf8LineC}\n`);

    // 3. No trailing newline and trailing blank line edge cases
    const noNlPath = path.join(tmpRoot, 'no-nl.log');
    fs.writeFileSync(noNlPath, 'alpha\nbeta\ngamma', 'utf8');
    const outNoNl = new PassThrough();
    let capturedNoNl = '';
    outNoNl.on('data', (c) => { capturedNoNl += c.toString('utf8'); });
    await tailFile(noNlPath, { tail: 2, chunkSize: 4, stdout: outNoNl });
    assert.equal(capturedNoNl, 'beta\ngamma\n');

    const emptyLinePath = path.join(tmpRoot, 'trailing-blank.log');
    fs.writeFileSync(emptyLinePath, 'first\n\n', 'utf8');
    const outBlank = new PassThrough();
    let capturedBlank = '';
    outBlank.on('data', (c) => { capturedBlank += c.toString('utf8'); });
    await tailFile(emptyLinePath, { tail: 1, chunkSize: 2, stdout: outBlank });
    assert.equal(capturedBlank, '\n');

    // 4. --follow tracks stat.size offset accurately after bounded reverse tail
    const ac = new AbortController();
    const outFollow = new PassThrough();
    let capturedFollow = '';
    outFollow.on('data', (c) => { capturedFollow += c.toString('utf8'); });
    const followPromise = tailFile(largePath, { tail: 2, follow: true, signal: ac.signal, stdout: outFollow });
    await new Promise((r) => setTimeout(r, 80));
    fs.appendFileSync(largePath, 'followed-line-1\nfollowed-line-2\n', 'utf8');
    await new Promise((r) => setTimeout(r, 550));
    ac.abort();
    await followPromise;
    assert.equal(
      capturedFollow,
      `${lines.slice(-2).join('\n')}\nfollowed-line-1\nfollowed-line-2\n`,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('atomicWriteFile enforces 0o600 permissions on .bak files when creating and updating', () => {
  if (process.platform === 'win32') return;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w54-bak-perms-'));
  const fakeEnv = { ...process.env, CODEX_HOME: path.join(tmpHome, '.codex') };
  try {
    const claudePath = path.join(tmpHome, '.claude.json');
    fs.writeFileSync(claudePath, JSON.stringify({ mcpServers: { existing: { command: 'x' } } }), {
      encoding: 'utf8',
      mode: 0o644,
    });
    fs.chmodSync(claudePath, 0o644);

    installLocalMcpClient({
      toolId: 'claude-code',
      mcpUrl: 'http://127.0.0.1:18990/mcp',
      token: 'rbk_mcp_secret_1',
      homeDir: tmpHome,
      env: fakeEnv,
    });

    const bakPath = `${claudePath}.bak`;
    assert.equal(fs.existsSync(bakPath), true);
    assert.equal(fs.statSync(claudePath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(bakPath).mode & 0o777, 0o600);

    // Even if .bak was somehow loosened, subsequent write re-locks .bak to 0o600
    fs.chmodSync(bakPath, 0o644);
    installLocalMcpClient({
      toolId: 'claude-code',
      mcpUrl: 'http://127.0.0.1:18991/mcp',
      token: 'rbk_mcp_secret_2',
      homeDir: tmpHome,
      env: fakeEnv,
    });
    assert.equal(fs.statSync(bakPath).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('stripJsonc strips comments and trailing commas only outside JSON string literals', () => {
  const input = `{
    // top-level comment
    "pattern": "foo, }",
    "arrayText": "bar, /* not comment */ ]",
    "escaped": "quote \\",} still string // kept",
    /* block comment
       spanning lines */
    "arr": [
      1, // trailing after item
      2, /* comment before closing bracket */
    ],
    "nested": {
      "x": "a,]b",
    }, // trailing after object
  }`;

  const parsed = JSON.parse(stripJsonc(input));
  assert.equal(parsed.pattern, 'foo, }');
  assert.equal(parsed.arrayText, 'bar, /* not comment */ ]');
  assert.equal(parsed.escaped, 'quote ",} still string // kept');
  assert.deepEqual(parsed.arr, [1, 2]);
  assert.deepEqual(parsed.nested, { x: 'a,]b' });

  // Integration check via installLocalMcpClient preserving existing JSONC string values
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w54-jsonc-'));
  try {
    const cursorDir = path.join(tmpHome, '.cursor');
    fs.mkdirSync(cursorDir, { recursive: true });
    fs.writeFileSync(
      path.join(cursorDir, 'mcp.json'),
      `{
        // keep user's server with ",}" inside env value
        "mcpServers": {
          "custom": {
            "command": "node",
            "args": ["a,}", "b,]"],
          },
        },
      }`,
      'utf8',
    );
    installLocalMcpClient({
      toolId: 'cursor',
      mcpUrl: 'http://127.0.0.1:18990/mcp',
      token: 'tok_jsonc',
      homeDir: tmpHome,
    });
    const written = JSON.parse(fs.readFileSync(path.join(cursorDir, 'mcp.json'), 'utf8'));
    assert.deepEqual(written.mcpServers.custom.args, ['a,}', 'b,]']);
    assert.equal(written.mcpServers.rokbot.url, 'http://127.0.0.1:18990/mcp');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('tomlEscape rejects all ASCII control chars [\\u0000-\\u001f\\u007f] while escaping valid inputs cleanly', () => {
  for (let code = 0; code <= 0x1f; code += 1) {
    const ch = String.fromCharCode(code);
    assert.throws(
      () => tomlEscape(`prefix${ch}suffix`),
      /Invalid control character/,
      `expected control char 0x${code.toString(16).padStart(2, '0')} to be rejected`,
    );
  }
  assert.throws(() => tomlEscape('prefix\u007fsuffix'), /Invalid control character/);

  assert.equal(
    tomlEscape('C:\\Program Files\\RokBot\\"bin"\\rokbot.exe'),
    'C:\\\\Program Files\\\\RokBot\\\\\\"bin\\"\\\\rokbot.exe',
  );
  assert.equal(tomlEscape('http://127.0.0.1:18990/mcp?a=1&b=2'), 'http://127.0.0.1:18990/mcp?a=1&b=2');
  assert.equal(tomlEscape('中文-token_123'), '中文-token_123');

  // Integration check via installLocalMcpClient for codex
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w54-toml-ctrl-'));
  const fakeEnv = { ...process.env, CODEX_HOME: path.join(tmpHome, '.codex') };
  try {
    assert.throws(
      () =>
        installLocalMcpClient({
          toolId: 'codex',
          mcpUrl: 'http://127.0.0.1:18990/mcp',
          token: 'bad\ttoken',
          homeDir: tmpHome,
          env: fakeEnv,
        }),
      /Invalid control character/,
    );
    assert.throws(
      () =>
        installLocalMcpClient({
          toolId: 'codex',
          mcpUrl: 'http://127.0.0.1:18990/mcp\x1b[31m',
          token: 'tok_ok',
          homeDir: tmpHome,
          env: fakeEnv,
        }),
      /Invalid control character/,
    );

    const res = installLocalMcpClient({
      toolId: 'codex',
      mcpUrl: 'http://127.0.0.1:18990/mcp',
      token: 'tok_"quoted"\\slash',
      mode: 'http',
      homeDir: tmpHome,
      env: fakeEnv,
    });
    assert.equal(res.ok, true);
    const detected = detectLocalMcpClients(tmpHome, fakeEnv).find((c) => c.id === 'codex');
    assert.equal(detected?.installed, true);
    assert.equal(detected?.endpointUrl, 'http://127.0.0.1:18990/mcp');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
