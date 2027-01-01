import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { downloadHostBundle, extractTarGzSafe } from '../src/lib/host-runtime.mjs';
import {
  detectLocalMcpClients,
  installLocalMcpClient,
  uninstallLocalMcpClient,
} from '../src/mcp/manager.mjs';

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

function buildTarGz(entries, { includeEof = true } = {}) {
  const chunks = [];
  for (const entry of entries) {
    const buf = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content ?? '', 'utf8');
    const typeFlag = entry.typeFlag ?? '0';
    const size = entry.overrideSize ?? (typeFlag === '5' ? 0 : buf.length);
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
  if (includeEof) {
    chunks.push(Buffer.alloc(1024, 0));
  }
  return zlib.gzipSync(Buffer.concat(chunks));
}

test('extractTarGzSafe rejects empty/truncated tar.gz (including header-boundary truncation) and trailing-slash regular files', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w53-tar-eof-'));
  try {
    // 1. Empty decompressed archive (no EOF zero blocks)
    const emptyTarGz = zlib.gzipSync(Buffer.alloc(0));
    await assert.rejects(
      () => extractTarGzSafe(emptyTarGz, path.join(tmpRoot, 'empty')),
      /不完整|截断|结束标记/,
    );

    // 2. Archive ending cleanly on a 512-byte header boundary after a valid entry without EOF zero blocks
    const headerBoundaryTruncated = buildTarGz(
      [{ name: 'hello.txt', content: 'world' }],
      { includeEof: false },
    );
    await assert.rejects(
      () => extractTarGzSafe(headerBoundaryTruncated, path.join(tmpRoot, 'boundary')),
      /不完整|截断|结束标记/,
    );

    // 3. Archive truncated after a PAX 'x' header before its target entry
    const paxOnlyTruncated = buildTarGz(
      [{ name: 'PaxHeader/foo', typeFlag: 'x', content: buildPaxRecord('path', 'foo.txt') }],
      { includeEof: true },
    );
    await assert.rejects(
      () => extractTarGzSafe(paxOnlyTruncated, path.join(tmpRoot, 'dangling-pax')),
      /扩展头缺少对应条目|截断/,
    );

    // 4. Trailing-slash regular file ('0') rejected directly and via PAX override
    const trailingSlashDirect = buildTarGz([{ name: 'dir/file/', typeFlag: '0', content: '' }]);
    await assert.rejects(
      () => extractTarGzSafe(trailingSlashDirect, path.join(tmpRoot, 'trailing-direct')),
      /不能以 "\/" 结尾/,
    );

    const trailingSlashPax = buildTarGz([
      { name: 'PaxHeader/x', typeFlag: 'x', content: buildPaxRecord('path', 'dir/via-pax/') },
      { name: 'placeholder', typeFlag: '0', content: '' },
    ]);
    await assert.rejects(
      () => extractTarGzSafe(trailingSlashPax, path.join(tmpRoot, 'trailing-pax')),
      /不能以 "\/" 结尾/,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('extractTarGzSafe extracts PAX (x/g) and GNU longname (L) entries safely while enforcing traversal and bounds', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w53-tar-pax-'));
  try {
    const longRelPath =
      'packages/very/deeply/nested/directory/structure/that/exceeds/one/hundred/characters/in/total/length/entry-point.mjs';
    assert.ok(longRelPath.length > 100);

    const gnuLongPath =
      'gnu/long/path/segment/exceeding/one/hundred/and/twenty/bytes/so/gnu/tar/must/emit/a/type/L/header/payload.json';
    assert.ok(gnuLongPath.length > 100);

    const paxRecords = Buffer.concat([
      buildPaxRecord('mtime', '1735689600.0'),
      buildPaxRecord('LIBARCHIVE.xattr.com.apple.quarantine', '0081;00000000;Safari;'),
      buildPaxRecord('path', longRelPath),
    ]);

    const archive = buildTarGz([
      { name: 'pax_global_header', typeFlag: 'g', content: buildPaxRecord('comment', 'release-build') },
      { name: 'PaxHeader/truncated', typeFlag: 'x', content: paxRecords },
      { name: 'truncated', typeFlag: '0', content: 'export const ok = true;\n', mode: 0o755 },
      // PAX x without path= (common macOS bsdtar metadata header) falls back to ustar header name
      { name: 'PaxHeader/meta', typeFlag: 'x', content: buildPaxRecord('mtime', '1735689601') },
      { name: 'plain.txt', typeFlag: '0', content: 'plain-ok' },
      // GNU 'L' longname (NUL-terminated)
      { name: '././@LongLink', typeFlag: 'L', content: Buffer.from(`${gnuLongPath}\0`, 'utf8') },
      { name: 'gnu_truncated', typeFlag: '0', content: '{"gnu":true}\n' },
    ]);

    const dest = path.join(tmpRoot, 'ok');
    await extractTarGzSafe(archive, dest);
    assert.equal(fs.readFileSync(path.join(dest, longRelPath), 'utf8'), 'export const ok = true;\n');
    assert.equal(fs.readFileSync(path.join(dest, 'plain.txt'), 'utf8'), 'plain-ok');
    assert.equal(fs.readFileSync(path.join(dest, gnuLongPath), 'utf8'), '{"gnu":true}\n');

    // Traversal via PAX 'x' path= is rejected
    const paxTraversal = buildTarGz([
      { name: 'PaxHeader/evil', typeFlag: 'x', content: buildPaxRecord('path', '../../escape.txt') },
      { name: 'safe-looking.txt', typeFlag: '0', content: 'pwn' },
    ]);
    await assert.rejects(
      () => extractTarGzSafe(paxTraversal, path.join(tmpRoot, 'pax-trav')),
      /路径穿越/,
    );

    // Control char via PAX 'x' path= is rejected
    const paxCtrl = buildTarGz([
      { name: 'PaxHeader/ctrl', typeFlag: 'x', content: buildPaxRecord('path', 'bad\nname.txt') },
      { name: 'safe-looking.txt', typeFlag: '0', content: 'pwn' },
    ]);
    await assert.rejects(
      () => extractTarGzSafe(paxCtrl, path.join(tmpRoot, 'pax-ctrl')),
      /控制字符/,
    );

    // Traversal via GNU 'L' is rejected
    const gnuTraversal = buildTarGz([
      { name: '././@LongLink', typeFlag: 'L', content: Buffer.from('../gnu-escape.txt\0', 'utf8') },
      { name: 'safe-looking.txt', typeFlag: '0', content: 'pwn' },
    ]);
    await assert.rejects(
      () => extractTarGzSafe(gnuTraversal, path.join(tmpRoot, 'gnu-trav')),
      /路径穿越/,
    );

    // Bounds enforced on PAX 'x' / GNU 'L' metadata size against maxEntryBytes
    const oversizedMeta = buildTarGz([
      { name: '././@LongLink', typeFlag: 'L', content: Buffer.from(`${'a'.repeat(512)}\0`, 'utf8') },
      { name: 'x.txt', typeFlag: '0', content: 'ok' },
    ]);
    await assert.rejects(
      () => extractTarGzSafe(oversizedMeta, path.join(tmpRoot, 'meta-cap'), { maxEntryBytes: 256 }),
      /扩展头大小超出上限/,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('downloadHostBundle streams tarRes.body without calling arrayBuffer(), cleans tmpDir on SHA mismatch, and supports EXDEV fallback', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w53-stream-dl-'));
  const archive = buildTarGz([
    { name: 'package.json', content: JSON.stringify({ name: '@rokbot/host', version: '0.5.0', dependencies: {} }) },
    { name: 'dist/cli.standalone.mjs', content: '// streamed host\n' },
  ]);
  const validSha = crypto.createHash('sha256').update(archive).digest('hex');

  const makeStreamingResponse = (buf) => {
    const stream = new ReadableStream({
      start(controller) {
        for (let i = 0; i < buf.length; i += 47) {
          controller.enqueue(buf.subarray(i, Math.min(i + 47, buf.length)));
        }
        controller.close();
      },
    });
    return {
      ok: true,
      status: 200,
      url: 'https://cdn.example.test/host.tar.gz',
      body: stream,
      async arrayBuffer() {
        throw new Error('arrayBuffer() must not be called when tarRes.body stream is available');
      },
    };
  };

  try {
    // 1. Streaming success without arrayBuffer()
    const okHome = path.join(tmpRoot, 'ok-stream');
    const res = await downloadHostBundle(okHome, {
      updatesUrl: 'https://updates.example.test',
      fetchImpl: async (url) => {
        if (String(url).endsWith('/host.json')) {
          return new Response(
            JSON.stringify({
              version: '0.5.0',
              downloadUrl: 'https://cdn.example.test/host.tar.gz',
              sha256: validSha,
            }),
            { status: 200 },
          );
        }
        return makeStreamingResponse(archive);
      },
    });
    assert.equal(res.version, '0.5.0');
    assert.equal(res.sha256, validSha);
    assert.equal(res.size, archive.length);
    assert.equal(fs.readFileSync(res.entry, 'utf8'), '// streamed host\n');
    assert.deepEqual(
      fs.readdirSync(okHome).filter((n) => n.startsWith('.host-dl-')),
      [],
    );

    // 2. SHA-256 mismatch during streaming download cleans tmpDir and leaves no host dir
    const badHome = path.join(tmpRoot, 'bad-sha-stream');
    const wrongSha = validSha.replace(/^./, validSha[0] === '0' ? '1' : '0');
    await assert.rejects(
      () =>
        downloadHostBundle(badHome, {
          updatesUrl: 'https://updates.example.test',
          fetchImpl: async (url) => {
            if (String(url).endsWith('/host.json')) {
              return new Response(
                JSON.stringify({
                  version: '0.5.0',
                  downloadUrl: 'https://cdn.example.test/host.tar.gz',
                  sha256: wrongSha,
                }),
                { status: 200 },
              );
            }
            return makeStreamingResponse(archive);
          },
        }),
      /SHA-256 校验失败/,
    );
    assert.equal(fs.existsSync(path.join(badHome, 'host')), false);
    assert.deepEqual(
      fs.readdirSync(badHome).filter((n) => n.startsWith('.host-dl-')),
      [],
    );

    // 3. EXDEV fallback from fs.renameSync to fs.cpSync installs host cleanly
    const exdevHome = path.join(tmpRoot, 'exdev-fallback');
    const origRenameSync = fs.renameSync;
    let renameExdevTriggered = false;
    fs.renameSync = (src, dst) => {
      if (String(dst) === path.join(exdevHome, 'host')) {
        renameExdevTriggered = true;
        throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
      }
      return origRenameSync(src, dst);
    };
    try {
      const exdevRes = await downloadHostBundle(exdevHome, {
        updatesUrl: 'https://updates.example.test',
        fetchImpl: async (url) => {
          if (String(url).endsWith('/host.json')) {
            return new Response(
              JSON.stringify({
                version: '0.5.0',
                downloadUrl: 'https://cdn.example.test/host.tar.gz',
                sha256: validSha,
              }),
              { status: 200 },
            );
          }
          return makeStreamingResponse(archive);
        },
      });
      assert.equal(renameExdevTriggered, true);
      assert.equal(fs.readFileSync(exdevRes.entry, 'utf8'), '// streamed host\n');
    } finally {
      fs.renameSync = origRenameSync;
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Codex TOML preserves multiline strings containing [mcp_servers.rokbot], ignores comments, and scopes detection to rokbot table', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w53-toml-'));
  const codexHome = path.join(tmpHome, '.codex');
  const configPath = path.join(codexHome, 'config.toml');
  const fakeEnv = { ...process.env, CODEX_HOME: codexHome };

  try {
    fs.mkdirSync(codexHome, { recursive: true });

    // 1. Commented and multiline-string occurrences must NOT trigger installed=true or get stripped
    const userOnlyToml = [
      '# [mcp_servers.rokbot]',
      '# url = "http://commented.example/mcp"',
      '',
      'developer_instructions = """',
      'Example config:',
      '[mcp_servers.rokbot]',
      'url = "http://inside-double-multiline.example/mcp"',
      '"""',
      '',
      "literal_note = '''",
      '[mcp_servers.rokbot]',
      "url = 'http://inside-single-multiline.example/mcp'",
      "'''",
      '',
      '[mcp_servers.other]',
      'url = "http://other-server.example/mcp"',
      '',
    ].join('\n');
    fs.writeFileSync(configPath, userOnlyToml, 'utf8');

    const beforeDetect = detectLocalMcpClients(tmpHome, fakeEnv).find((c) => c.id === 'codex');
    assert.equal(beforeDetect?.installed, false);
    assert.equal(beforeDetect?.mode, null);
    assert.equal(beforeDetect?.endpointUrl, null);

    const noopUninstall = uninstallLocalMcpClient('codex', tmpHome, fakeEnv);
    assert.equal(noopUninstall.ok, true);
    assert.equal(noopUninstall.removed, false);
    assert.equal(fs.readFileSync(configPath, 'utf8'), userOnlyToml);

    // 2. Installing and uninstalling preserves the multiline strings and sibling [mcp_servers.other]
    installLocalMcpClient({
      toolId: 'codex',
      mcpUrl: 'http://127.0.0.1:18990/mcp',
      token: 'tok_w53',
      mode: 'http',
      homeDir: tmpHome,
      env: fakeEnv,
    });
    const afterInstall = fs.readFileSync(configPath, 'utf8');
    assert.equal(afterInstall.includes('url = "http://inside-double-multiline.example/mcp"'), true);
    assert.equal(afterInstall.includes("url = 'http://inside-single-multiline.example/mcp'"), true);
    assert.equal(afterInstall.includes('[mcp_servers.other]'), true);

    const afterUninstall = uninstallLocalMcpClient('codex', tmpHome, fakeEnv);
    assert.equal(afterUninstall.removed, true);
    assert.equal(fs.readFileSync(configPath, 'utf8').trim(), userOnlyToml.trim());

    // 3. Quoted table header [mcp_servers."rokbot"] is detected accurately, and URL does NOT bleed from later tables
    fs.writeFileSync(
      configPath,
      [
        '# [mcp_servers.rokbot]',
        'note = """',
        '[mcp_servers.rokbot]',
        'url = "http://fake-in-multiline.example/mcp"',
        '"""',
        '',
        '[mcp_servers."rokbot"]',
        '# url = "http://commented-out.example/mcp"',
        'url = "http://127.0.0.1:28990/mcp"',
        '',
        '[mcp_servers.other]',
        'url = "http://should-not-bleed.example/mcp"',
        '',
      ].join('\n'),
      'utf8',
    );
    const quotedDetect = detectLocalMcpClients(tmpHome, fakeEnv).find((c) => c.id === 'codex');
    assert.equal(quotedDetect?.installed, true);
    assert.equal(quotedDetect?.mode, 'http');
    assert.equal(quotedDetect?.endpointUrl, 'http://127.0.0.1:28990/mcp');

    // 4. Scoped stdio detection without bleeding url from [mcp_servers.other]
    fs.writeFileSync(
      configPath,
      [
        "[mcp_servers.'rokbot']",
        'command = "rokbot"',
        'args = [',
        '  "mcp",',
        '  "serve",',
        '  "--url",',
        '  "http://127.0.0.1:29990/mcp",',
        ']',
        '',
        '[mcp_servers.rokbot.env]',
        'url = "http://env-should-not-override.example/mcp"',
        '',
        '[mcp_servers.other]',
        'url = "http://other-should-not-bleed.example/mcp"',
        '',
      ].join('\n'),
      'utf8',
    );
    const stdioDetect = detectLocalMcpClients(tmpHome, fakeEnv).find((c) => c.id === 'codex');
    assert.equal(stdioDetect?.installed, true);
    assert.equal(stdioDetect?.mode, 'stdio');
    assert.equal(stdioDetect?.endpointUrl, 'http://127.0.0.1:29990/mcp');

    // 5. [mcp_servers.rokbot] with command only (no url) does not pick up [mcp_servers.other]'s url
    fs.writeFileSync(
      configPath,
      [
        '[mcp_servers.rokbot]',
        'command = "rokbot"',
        'args = ["mcp", "serve"]',
        '',
        '[mcp_servers.other]',
        'url = "http://other-should-not-bleed.example/mcp"',
        '',
      ].join('\n'),
      'utf8',
    );
    const noUrlDetect = detectLocalMcpClients(tmpHome, fakeEnv).find((c) => c.id === 'codex');
    assert.equal(noUrlDetect?.installed, true);
    assert.equal(noUrlDetect?.mode, 'stdio');
    assert.equal(noUrlDetect?.endpointUrl, null);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
