import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import zlib from 'node:zlib';
import { extractTarGzSafe, tailFile } from '../src/lib/host-runtime.mjs';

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
    const hdr = makeTarHeader({
      name: entry.name,
      size: entry.typeFlag === '5' ? 0 : buf.length,
      mode: entry.mode ?? (entry.typeFlag === '5' ? 0o755 : 0o644),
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

test('extractTarGzSafe handles __proto__ and Object.prototype keys in PAX headers without prototype pollution', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w65-pax-proto-'));
  try {
    const globalPaxPayload = Buffer.concat([
      buildPaxRecord('__proto__', 'polluted-global'),
      buildPaxRecord('constructor', 'polluted-ctor'),
    ]);
    const localPaxPayload = Buffer.concat([
      buildPaxRecord('__proto__', 'polluted-local'),
      buildPaxRecord('toString', 'not-a-function'),
      buildPaxRecord('path', 'safe/dir/file.txt'),
    ]);

    const archive = buildTarGz([
      { name: 'pax_global_header', typeFlag: 'g', content: globalPaxPayload },
      { name: 'PaxHeader/file', typeFlag: 'x', content: localPaxPayload },
      { name: 'ignored-placeholder', typeFlag: '0', content: 'clean-content' },
    ]);

    const dest = path.join(tmpRoot, 'out');
    await extractTarGzSafe(archive, dest);

    assert.equal(fs.readFileSync(path.join(dest, 'safe', 'dir', 'file.txt'), 'utf8'), 'clean-content');
    assert.equal(({}).polluted, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted'), false);
    assert.equal(typeof ({}).toString, 'function');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('tailFile({ follow: true }) prevents overlapping poll ticks during slow I/O and recovers after transient errors', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w65-tail-overlap-'));
  const origOpen = fsp.open;
  try {
    const logPath = path.join(tmpRoot, 'follow.log');
    fs.writeFileSync(logPath, 'initial-line\n', 'utf8');

    let activeReads = 0;
    let maxConcurrentReads = 0;
    let readCallCount = 0;
    let slowFirstPoll = true;
    let failNextPoll = false;

    fsp.open = async (targetPath, flags, ...rest) => {
      const fh = await origOpen(targetPath, flags, ...rest);
      if (String(targetPath) === logPath && flags === 'r') {
        const origRead = fh.read.bind(fh);
        fh.read = async (...rArgs) => {
          readCallCount += 1;
          activeReads += 1;
          maxConcurrentReads = Math.max(maxConcurrentReads, activeReads);
          try {
            if (failNextPoll) {
              failNextPoll = false;
              throw Object.assign(new Error('EIO: transient read error'), { code: 'EIO' });
            }
            if (slowFirstPoll && readCallCount >= 2) {
              // Hold the first follow-poll read across >2 interval ticks (400ms each)
              slowFirstPoll = false;
              await new Promise((r) => setTimeout(r, 950));
            }
            return await origRead(...rArgs);
          } finally {
            activeReads -= 1;
          }
        };
      }
      return fh;
    };

    const ac = new AbortController();
    const out = new PassThrough();
    let captured = '';
    out.on('data', (chunk) => {
      captured += chunk.toString('utf8');
    });

    const tailPromise = tailFile(logPath, {
      tail: 10,
      follow: true,
      signal: ac.signal,
      stdout: out,
    });

    // Wait for initial tail, then append data that triggers slow first follow poll
    await new Promise((r) => setTimeout(r, 120));
    fs.appendFileSync(logPath, 'slow-1\nslow-2\n', 'utf8');

    // Wait long enough for slow poll (950ms) + multiple 400ms intervals to have fired
    await new Promise((r) => setTimeout(r, 1_500));

    // Trigger a transient error on the next append, then recover with another append
    failNextPoll = true;
    fs.appendFileSync(logPath, 'after-err-1\n', 'utf8');
    await new Promise((r) => setTimeout(r, 550));
    fs.appendFileSync(logPath, 'after-err-2\n', 'utf8');
    await new Promise((r) => setTimeout(r, 550));

    ac.abort();
    await tailPromise;

    assert.equal(maxConcurrentReads, 1, 'follow polls must never overlap concurrently');
    assert.equal(
      captured,
      'initial-line\nslow-1\nslow-2\nafter-err-1\nafter-err-2\n',
    );
  } finally {
    fsp.open = origOpen;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
