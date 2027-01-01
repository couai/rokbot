import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import zlib from 'node:zlib';
import { extractTarGzSafe } from '../src/lib/host-runtime.mjs';
import {
  detectLocalMcpClients,
  installLocalMcpClient,
  uninstallLocalMcpClient,
} from '../src/mcp/manager.mjs';

function buildTarGzEntries(entries) {
  const chunks = [];
  for (const entry of entries) {
    const {
      name,
      prefix = '',
      content = Buffer.alloc(0),
      mode = entry.typeFlag === '5' ? 0o755 : 0o644,
      typeFlag = '0',
      linkName = '',
      overrideSize = null,
    } = entry;
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const size = overrideSize ?? (typeFlag === '0' ? buf.length : 0);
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

    chunks.push(hdr);
    if (typeFlag === '0' && buf.length > 0) {
      const padLen = (512 - (buf.length % 512)) % 512;
      chunks.push(buf, Buffer.alloc(padLen, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks));
}

test('codex MCP uninstall and install strip unmanaged [mcp_servers.rokbot] and sub-tables while preserving siblings', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w52-codex-'));
  const codexHome = path.join(tmpHome, '.codex');
  const configPath = path.join(codexHome, 'config.toml');
  const fakeEnv = { ...process.env, CODEX_HOME: codexHome };

  try {
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      configPath,
      [
        'model = "gpt-5.3-codex"',
        '',
        '[mcp_servers.other]',
        'command = "npx"',
        'args = ["-y", "other-mcp"]',
        '',
        '[mcp_servers.rokbot]',
        'command = "rokbot"',
        'args = ["mcp", "serve", "--url", "http://127.0.0.1:18990/mcp"]',
        '',
        '[mcp_servers.rokbot.env]',
        'ROKBOT_MCP_TOKEN = "old-unmanaged-token"',
        '',
        '[mcp_servers.rokbot.http_headers]',
        '"Authorization" = "Bearer old-unmanaged-token"',
        '',
        '[mcp_servers.rokbot2]',
        'url = "https://keep-similar-name.example/mcp"',
        '',
      ].join('\n'),
      'utf8',
    );

    const installRes = installLocalMcpClient({
      toolId: 'codex',
      mcpUrl: 'http://127.0.0.1:19999/mcp',
      token: 'new-managed-token',
      mode: 'http',
      homeDir: tmpHome,
      env: fakeEnv,
    });
    assert.equal(installRes.ok, true);

    const afterInstall = fs.readFileSync(configPath, 'utf8');
    assert.equal((afterInstall.match(/^\[mcp_servers\.rokbot\]$/gm) || []).length, 1);
    assert.equal(afterInstall.includes('old-unmanaged-token'), false);
    assert.equal(afterInstall.includes('[mcp_servers.rokbot.env]'), false);
    assert.equal(afterInstall.includes('new-managed-token'), true);
    assert.equal(afterInstall.includes('[mcp_servers.other]'), true);
    assert.equal(afterInstall.includes('[mcp_servers.rokbot2]'), true);

    const detected = detectLocalMcpClients(tmpHome, fakeEnv).find((c) => c.id === 'codex');
    assert.equal(detected?.installed, true);
    assert.equal(detected?.mode, 'http');
    assert.equal(detected?.endpointUrl, 'http://127.0.0.1:19999/mcp');

    // Now write an unmanaged block at the top of config.toml and verify uninstallLocalMcpClient removes it cleanly.
    fs.writeFileSync(
      configPath,
      [
        '[mcp_servers.rokbot]',
        'command = "rokbot"',
        '',
        '[mcp_servers.rokbot.env]',
        'ROKBOT_MCP_TOKEN = "manual-only"',
        '',
        '[mcp_servers.other]',
        'command = "npx"',
        '',
      ].join('\n'),
      'utf8',
    );

    const uninstallRes = uninstallLocalMcpClient('codex', tmpHome, fakeEnv);
    assert.equal(uninstallRes.ok, true);
    assert.equal(uninstallRes.removed, true);

    const afterUninstall = fs.readFileSync(configPath, 'utf8');
    assert.equal(afterUninstall.includes('[mcp_servers.rokbot]'), false);
    assert.equal(afterUninstall.includes('[mcp_servers.rokbot.env]'), false);
    assert.equal(afterUninstall.includes('manual-only'), false);
    assert.equal(afterUninstall.trim(), '[mcp_servers.other]\ncommand = "npx"');

    // Second uninstall when no rokbot section exists returns removed: false without altering sibling config.
    const secondUninstall = uninstallLocalMcpClient('codex', tmpHome, fakeEnv);
    assert.equal(secondUninstall.ok, true);
    assert.equal(secondUninstall.removed, false);
    assert.equal(fs.readFileSync(configPath, 'utf8'), afterUninstall);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('extractTarGzSafe extracts valid tar.gz archives via streaming (Buffer and Readable stream)', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w52-tar-ok-'));
  try {
    const largePayload = Buffer.alloc(180 * 1024, 0x61); // spans multiple 64 KiB gunzip chunks
    largePayload.write('END_MARKER', largePayload.length - 10, 'utf8');

    const archive = buildTarGzEntries([
      { name: './', typeFlag: '5' },
      { name: './dist/', typeFlag: '5' },
      { name: './dist/cli.standalone.mjs', content: largePayload, mode: 0o755 },
      { name: 'empty.txt', content: '' },
      { name: 'nested.json', prefix: 'sub/dir', content: '{"ok":true}\n' },
    ]);

    const destFromBuf = path.join(tmpRoot, 'from-buf');
    await extractTarGzSafe(archive, destFromBuf);
    assert.equal(fs.readFileSync(path.join(destFromBuf, 'dist', 'cli.standalone.mjs')).equals(largePayload), true);
    assert.equal(fs.readFileSync(path.join(destFromBuf, 'empty.txt'), 'utf8'), '');
    assert.equal(fs.readFileSync(path.join(destFromBuf, 'sub', 'dir', 'nested.json'), 'utf8'), '{"ok":true}\n');

    const destFromStream = path.join(tmpRoot, 'from-stream');
    async function* smallChunks() {
      for (let i = 0; i < archive.length; i += 73) {
        yield archive.subarray(i, Math.min(i + 73, archive.length));
      }
    }
    await extractTarGzSafe(Readable.from(smallChunks()), destFromStream);
    assert.equal(fs.readFileSync(path.join(destFromStream, 'dist', 'cli.standalone.mjs')).equals(largePayload), true);
    assert.equal(fs.readFileSync(path.join(destFromStream, 'sub', 'dir', 'nested.json'), 'utf8'), '{"ok":true}\n');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('extractTarGzSafe rejects traversal, backslash, control chars, symlinks, hardlinks, and non-regular entries', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w52-tar-sec-'));
  try {
    const cases = [
      {
        label: 'parent traversal',
        entry: { name: '../escape.txt', content: 'pwn' },
        pattern: /路径穿越/,
      },
      {
        label: 'nested traversal',
        entry: { name: 'a/../../escape.txt', content: 'pwn' },
        pattern: /路径穿越/,
      },
      {
        label: 'absolute path',
        entry: { name: '/etc/passwd', content: 'pwn' },
        pattern: /绝对路径/,
      },
      {
        label: 'windows drive path',
        entry: { name: 'C:/evil.txt', content: 'pwn' },
        pattern: /绝对路径/,
      },
      {
        label: 'backslash path',
        entry: { name: 'sub\\evil.txt', content: 'pwn' },
        pattern: /反斜杠/,
      },
      {
        label: 'control char path',
        entry: { name: 'bad\nname.txt', content: 'pwn' },
        pattern: /控制字符/,
      },
      {
        label: 'symlink entry',
        entry: { name: 'link', typeFlag: '2', linkName: '/etc/passwd' },
        pattern: /符号链接/,
      },
      {
        label: 'hardlink entry',
        entry: { name: 'hard', typeFlag: '1', linkName: 'target.txt' },
        pattern: /硬链接/,
      },
      {
        label: 'fifo non-regular entry',
        entry: { name: 'pipe', typeFlag: '6' },
        pattern: /非普通文件/,
      },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const { label, entry, pattern } = cases[i];
      const dest = path.join(tmpRoot, `case-${i}`);
      const archive = buildTarGzEntries([entry]);
      await assert.rejects(() => extractTarGzSafe(archive, dest), pattern, `expected rejection for ${label}`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('extractTarGzSafe enforces maxTotalBytes, maxEntryBytes, and maxEntries bounds', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w52-tar-caps-'));
  try {
    // 1. maxTotalBytes cap (gzip bomb / oversized decompressed output)
    const bigTar = buildTarGzEntries([
      { name: 'payload.bin', content: Buffer.alloc(128 * 1024, 0x42) },
    ]);
    await assert.rejects(
      () => extractTarGzSafe(bigTar, path.join(tmpRoot, 'cap-total'), { maxTotalBytes: 32 * 1024 }),
      /上限|exceeded|maxOutputLength/i,
    );

    // 2. maxEntryBytes cap (single entry exceeds per-entry limit even if total is under maxTotalBytes)
    const entryCapTar = buildTarGzEntries([
      { name: 'too-big.bin', content: Buffer.alloc(4096, 0x43) },
    ]);
    await assert.rejects(
      () =>
        extractTarGzSafe(entryCapTar, path.join(tmpRoot, 'cap-entry'), {
          maxTotalBytes: 1024 * 1024,
          maxEntryBytes: 2048,
        }),
      /条目大小超出上限/,
    );

    // 3. maxEntries cap
    const manyEntriesTar = buildTarGzEntries([
      { name: 'f1.txt', content: '1' },
      { name: 'f2.txt', content: '2' },
      { name: 'f3.txt', content: '3' },
      { name: 'f4.txt', content: '4' },
    ]);
    await assert.rejects(
      () => extractTarGzSafe(manyEntriesTar, path.join(tmpRoot, 'cap-count'), { maxEntries: 3 }),
      /条目数量超出上限/,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
