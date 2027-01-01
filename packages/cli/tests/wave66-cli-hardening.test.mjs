import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { tailFile } from '../src/lib/host-runtime.mjs';

test('tailFile({ follow: true }) with pre-aborted signal returns upfront without TDZ error or listener registration', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w66-preaborted-'));
  const origOnce = process.once.bind(process);
  const origOff = process.off.bind(process);
  try {
    const logPath = path.join(tmpRoot, 'preaborted.log');
    fs.writeFileSync(logPath, 'line-1\nline-2\nline-3\n', 'utf8');

    const ac = new AbortController();
    ac.abort();

    let sigintRegistrations = 0;
    process.once = (event, listener) => {
      if (event === 'SIGINT') sigintRegistrations += 1;
      return origOnce(event, listener);
    };

    let abortListenerRegistrations = 0;
    const origAdd = ac.signal.addEventListener.bind(ac.signal);
    ac.signal.addEventListener = (type, listener, opts) => {
      if (type === 'abort') abortListenerRegistrations += 1;
      return origAdd(type, listener, opts);
    };

    const out = new PassThrough();
    let captured = '';
    out.on('data', (chunk) => {
      captured += chunk.toString('utf8');
    });

    await tailFile(logPath, {
      tail: 2,
      follow: true,
      signal: ac.signal,
      stdout: out,
    });

    assert.equal(captured, 'line-2\nline-3\n');
    assert.equal(sigintRegistrations, 0, 'pre-aborted signal must skip SIGINT registration');
    assert.equal(abortListenerRegistrations, 0, 'pre-aborted signal must skip abort listener registration');
    assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
  } finally {
    process.once = origOnce;
    process.off = origOff;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('tailFile({ follow: true }) handles signal becoming aborted synchronously after initial tail and cleans up abort listener on SIGINT', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w66-sigint-cleanup-'));
  const origOnce = process.once.bind(process);
  const origOff = process.off.bind(process);
  try {
    const logPath = path.join(tmpRoot, 'sigint.log');
    fs.writeFileSync(logPath, 'alpha\nbeta\n', 'utf8');

    const ac = new AbortController();
    let capturedStop = null;
    let offCalls = 0;
    process.once = (event, listener) => {
      if (event === 'SIGINT') capturedStop = listener;
      return origOnce(event, listener);
    };
    process.off = (event, listener) => {
      if (event === 'SIGINT' && listener === capturedStop) offCalls += 1;
      return origOff(event, listener);
    };

    let addCalls = 0;
    let removeCalls = 0;
    const origAdd = ac.signal.addEventListener.bind(ac.signal);
    const origRemove = ac.signal.removeEventListener.bind(ac.signal);
    ac.signal.addEventListener = (type, listener, opts) => {
      if (type === 'abort') addCalls += 1;
      return origAdd(type, listener, opts);
    };
    ac.signal.removeEventListener = (type, listener, opts) => {
      if (type === 'abort') removeCalls += 1;
      return origRemove(type, listener, opts);
    };

    const out = new PassThrough();
    let captured = '';
    out.on('data', (chunk) => {
      captured += chunk.toString('utf8');
    });

    const tailPromise = tailFile(logPath, {
      tail: 1,
      follow: true,
      signal: ac.signal,
      stdout: out,
    });

    await new Promise((r) => setTimeout(r, 60));
    assert.equal(typeof capturedStop, 'function');
    assert.equal(addCalls, 1);
    assert.equal(getEventListeners(ac.signal, 'abort').length, 1);

    // Simulate SIGINT stopping tailFile while AbortSignal remains un-aborted
    capturedStop();
    await tailPromise;

    assert.equal(captured, 'beta\n');
    assert.equal(offCalls, 1, 'stop() must remove SIGINT handler');
    assert.equal(removeCalls, 1, 'stop() must remove abort listener from signal');
    assert.equal(getEventListeners(ac.signal, 'abort').length, 0, 'signal must not retain abort listener after SIGINT');
  } finally {
    process.once = origOnce;
    process.off = origOff;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('tailFile({ follow: true }) handles signal aborting synchronously right at listener check without TDZ ReferenceError', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w66-sync-abort-race-'));
  const origOnce = process.once.bind(process);
  const origOff = process.off.bind(process);
  try {
    const logPath = path.join(tmpRoot, 'race.log');
    fs.writeFileSync(logPath, 'first\n', 'utf8');

    const ac = new AbortController();
    // Simulate signal aborting between the upfront check and the inside-promise check
    // (e.g. from a SIGINT listener or synchronous getter transition).
    let readCount = 0;
    const syntheticSignal = {
      get aborted() {
        readCount += 1;
        return readCount >= 2;
      },
      addEventListener() {},
      removeEventListener() {},
    };

    let offCalls = 0;
    process.once = (event, listener) => origOnce(event, listener);
    process.off = (event, listener) => {
      if (event === 'SIGINT') offCalls += 1;
      return origOff(event, listener);
    };

    const out = new PassThrough();
    let captured = '';
    out.on('data', (chunk) => {
      captured += chunk.toString('utf8');
    });

    await tailFile(logPath, {
      tail: 1,
      follow: true,
      signal: syntheticSignal,
      stdout: out,
    });

    assert.equal(captured, 'first\n');
    assert.equal(offCalls, 1);
    assert.equal(ac.signal.aborted, false);
  } finally {
    process.once = origOnce;
    process.off = origOff;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('tailFile({ follow: true }) reads large deltas in bounded chunks with a single reusable buffer and preserves stream integrity', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w66-bounded-follow-'));
  const origOpen = fsp.open;
  try {
    const logPath = path.join(tmpRoot, 'burst.log');
    fs.writeFileSync(logPath, 'seed-line\n', 'utf8');

    const followReadBuffers = new Set();
    const followReadLengths = [];
    let initialReadDone = false;

    fsp.open = async (targetPath, flags, ...rest) => {
      const fh = await origOpen(targetPath, flags, ...rest);
      if (String(targetPath) === logPath && flags === 'r') {
        const origRead = fh.read.bind(fh);
        fh.read = async (buf, offset, length, position) => {
          if (initialReadDone) {
            followReadBuffers.add(buf);
            followReadLengths.push(length);
          }
          return origRead(buf, offset, length, position);
        };
      }
      return fh;
    };

    const ac = new AbortController();
    // Use a paused PassThrough (attach data consumer only after abort) so any unsafe
    // reuse of the underlying buffer before stream consumption would corrupt earlier chunks.
    const out = new PassThrough();

    const tailPromise = tailFile(logPath, {
      tail: 1,
      follow: true,
      signal: ac.signal,
      stdout: out,
    });

    // Wait for initial tail to complete before flipping initialReadDone
    await new Promise((r) => setTimeout(r, 80));
    initialReadDone = true;

    // Append > 200 KiB (> 3 * 64 KiB) in one burst
    const burstA = `${Array.from({ length: 2200 }, (_, i) => `burstA-${String(i).padStart(4, '0')}-${'a'.repeat(85)}`).join('\n')}\n`;
    assert.ok(Buffer.byteLength(burstA, 'utf8') > 200 * 1024);
    fs.appendFileSync(logPath, burstA, 'utf8');

    await new Promise((r) => setTimeout(r, 550));

    // Append a second multi-chunk burst across a subsequent poll tick
    const burstB = `${Array.from({ length: 900 }, (_, i) => `burstB-${String(i).padStart(4, '0')}-${'b'.repeat(85)}`).join('\n')}\n`;
    assert.ok(Buffer.byteLength(burstB, 'utf8') > 80 * 1024);
    fs.appendFileSync(logPath, burstB, 'utf8');

    await new Promise((r) => setTimeout(r, 550));

    ac.abort();
    await tailPromise;
    out.end();

    const chunks = [];
    for await (const chunk of out) {
      chunks.push(chunk);
    }
    const output = Buffer.concat(chunks).toString('utf8');

    assert.equal(output, `seed-line\n${burstA}${burstB}`);
    assert.equal(followReadBuffers.size, 1, 'follow polls must reuse a single read buffer');
    const [reusedBuf] = [...followReadBuffers];
    assert.equal(reusedBuf.length, 64 * 1024);
    assert.ok(followReadLengths.length >= 6, `expected >= 6 bounded reads, got ${followReadLengths.length}`);
    assert.ok(
      followReadLengths.every((len) => len > 0 && len <= 64 * 1024),
      `every follow read must be <= 64 KiB, got ${JSON.stringify(followReadLengths)}`,
    );
  } finally {
    fsp.open = origOpen;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
