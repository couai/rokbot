import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { downloadTailcatBinary, tailcatPaths, tailcatReleaseAssetName } from '../src/tailcat/manager.mjs';

function buildSingleFileTarGz(fileName, contentBuf, mode = 0o755) {
  const hdr = Buffer.alloc(512, 0);
  hdr.write(fileName, 0, Math.min(100, Buffer.byteLength(fileName)), 'utf8');
  hdr.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
  hdr.write('0000000\0', 108, 8, 'ascii');
  hdr.write('0000000\0', 116, 8, 'ascii');
  hdr.write(`${contentBuf.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  hdr.write('00000000000\0', 136, 12, 'ascii');
  hdr.fill(0x20, 148, 156);
  hdr[156] = '0'.charCodeAt(0);
  hdr.write('ustar\0', 257, 6, 'ascii');
  hdr.write('00', 263, 2, 'ascii');
  let chksum = 0;
  for (let i = 0; i < 512; i += 1) chksum += hdr[i];
  hdr.write(`${chksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  const padLen = (512 - (contentBuf.length % 512)) % 512;
  return zlib.gzipSync(Buffer.concat([hdr, contentBuf, Buffer.alloc(padLen, 0), Buffer.alloc(1024, 0)]));
}

function responseWithUrl(body, init, finalUrl) {
  const res = new Response(body, init);
  if (finalUrl) {
    Object.defineProperty(res, 'url', { value: finalUrl, configurable: true });
  }
  return res;
}

test('downloadTailcatBinary rejects non-loopback http://, non-HTTP(S) schemes, and embedded credentials before fetching SHA256SUMS.txt', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-tc-url-'));
  const prevEnv = process.env.ROKBOT_TAILCAT_RELEASE_URL;

  try {
    const rejectedBases = [
      { url: 'http://downloads.example.test/releases/v1', pattern: /HTTPS/ },
      { url: 'http://127.0.0.1.evil.test/releases/v1', pattern: /HTTPS/ },
      { url: 'ftp://downloads.example.test/releases/v1', pattern: /HTTPS/ },
      { url: 'file:///tmp/tailcat-releases', pattern: /HTTPS/ },
      { url: 'https://user:secret@downloads.example.test/releases/v1', pattern: /内嵌凭据/ },
      { url: 'http://user:secret@127.0.0.1:8080/releases/v1', pattern: /内嵌凭据/ },
    ];

    for (const { url, pattern } of rejectedBases) {
      let fetched = false;
      await assert.rejects(
        () =>
          downloadTailcatBinary({
            dir: tmpRoot,
            releaseBaseUrl: url,
            platform: 'linux',
            arch: 'x64',
            fetchImpl: async () => {
              fetched = true;
              throw new Error('fetch should not be called');
            },
          }),
        pattern,
      );
      assert.equal(fetched, false, `expected no fetch for releaseBaseUrl=${url}`);

      let envFetched = false;
      process.env.ROKBOT_TAILCAT_RELEASE_URL = url;
      await assert.rejects(
        () =>
          downloadTailcatBinary({
            dir: tmpRoot,
            platform: 'linux',
            arch: 'x64',
            fetchImpl: async () => {
              envFetched = true;
              throw new Error('fetch should not be called');
            },
          }),
        pattern,
      );
      assert.equal(envFetched, false, `expected no fetch for ROKBOT_TAILCAT_RELEASE_URL=${url}`);
    }
  } finally {
    if (prevEnv === undefined) delete process.env.ROKBOT_TAILCAT_RELEASE_URL;
    else process.env.ROKBOT_TAILCAT_RELEASE_URL = prevEnv;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('downloadTailcatBinary fails closed when https:// redirects downgrade to non-loopback http:// or unsafe URLs', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-tc-redir-'));
  const assetName = tailcatReleaseAssetName('linux', 'x64');
  const archiveBuf = buildSingleFileTarGz('rokbot-tailcat', Buffer.from('#!/bin/sh\necho ok\n', 'utf8'));
  const validSha = crypto.createHash('sha256').update(archiveBuf).digest('hex');

  try {
    // 1. sumsRes.url redirects from https:// to non-loopback http:// (asset must never be fetched)
    let assetFetchedAfterSumsRedirect = false;
    await assert.rejects(
      () =>
        downloadTailcatBinary({
          dir: path.join(tmpRoot, 'sums-redir'),
          releaseBaseUrl: 'https://releases.example.test/v1',
          platform: 'linux',
          arch: 'x64',
          fetchImpl: async (url) => {
            if (String(url).endsWith('/SHA256SUMS.txt')) {
              return responseWithUrl(
                `${validSha}  ${assetName}\n`,
                { status: 200 },
                'http://downgrade.example.test/v1/SHA256SUMS.txt',
              );
            }
            assetFetchedAfterSumsRedirect = true;
            return new Response(archiveBuf, { status: 200 });
          },
        }),
      /HTTPS/,
    );
    assert.equal(assetFetchedAfterSumsRedirect, false);

    // 2. sumsRes.url downgrade still fails closed even if allowUnverified is true
    await assert.rejects(
      () =>
        downloadTailcatBinary({
          dir: path.join(tmpRoot, 'sums-redir-unverified'),
          releaseBaseUrl: 'https://releases.example.test/v1',
          platform: 'linux',
          arch: 'x64',
          allowUnverified: true,
          fetchImpl: async (url) => {
            if (String(url).endsWith('/SHA256SUMS.txt')) {
              return responseWithUrl(
                'not found',
                { status: 404 },
                'http://downgrade.example.test/v1/SHA256SUMS.txt',
              );
            }
            return new Response(archiveBuf, { status: 200 });
          },
        }),
      /HTTPS/,
    );

    // 3. assetRes.url redirects from https:// to non-loopback http://
    const assetDir = path.join(tmpRoot, 'asset-redir');
    await assert.rejects(
      () =>
        downloadTailcatBinary({
          dir: assetDir,
          releaseBaseUrl: 'https://releases.example.test/v1',
          platform: 'linux',
          arch: 'x64',
          fetchImpl: async (url) => {
            if (String(url).endsWith('/SHA256SUMS.txt')) {
              return responseWithUrl(
                `${validSha}  ${assetName}\n`,
                { status: 200 },
                'https://objects.example.test/v1/SHA256SUMS.txt',
              );
            }
            return responseWithUrl(
              archiveBuf,
              { status: 200 },
              `http://downgrade.example.test/v1/${assetName}`,
            );
          },
        }),
      /HTTPS/,
    );
    assert.equal(fs.existsSync(path.join(tailcatPaths(assetDir).binDir, 'rokbot-tailcat')), false);

    // 4. assetRes.url redirects to URL with embedded credentials
    await assert.rejects(
      () =>
        downloadTailcatBinary({
          dir: path.join(tmpRoot, 'asset-creds'),
          releaseBaseUrl: 'https://releases.example.test/v1',
          platform: 'linux',
          arch: 'x64',
          fetchImpl: async (url) => {
            if (String(url).endsWith('/SHA256SUMS.txt')) {
              return responseWithUrl(
                `${validSha}  ${assetName}\n`,
                { status: 200 },
                'https://objects.example.test/v1/SHA256SUMS.txt',
              );
            }
            return responseWithUrl(
              archiveBuf,
              { status: 200 },
              `https://user:pass@objects.example.test/v1/${assetName}`,
            );
          },
        }),
      /内嵌凭据/,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('downloadTailcatBinary allows loopback http://127.0.0.1 mock server with valid SHA256SUMS.txt', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-tc-loopback-'));
  const assetName = tailcatReleaseAssetName('linux', 'x64');
  const binContent = Buffer.from('#!/bin/sh\necho loopback-ok\n', 'utf8');
  const archiveBuf = buildSingleFileTarGz('rokbot-tailcat', binContent, 0o755);
  const validSha = crypto.createHash('sha256').update(archiveBuf).digest('hex');

  const srv = http.createServer((req, res) => {
    if (req.url === '/SHA256SUMS.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`${validSha}  ${assetName}\n`);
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

  try {
    const dl = await downloadTailcatBinary({
      dir: path.join(tmpRoot, 'tc'),
      releaseBaseUrl: `http://127.0.0.1:${port}`,
      platform: 'linux',
      arch: 'x64',
    });
    assert.equal(dl.ok, true);
    assert.equal(dl.verified, true);
    assert.equal(dl.sha256, validSha);
    assert.equal(fs.readFileSync(dl.binaryPath, 'utf8'), binContent.toString('utf8'));
  } finally {
    await new Promise((r) => srv.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
