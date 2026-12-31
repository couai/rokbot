import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BoxdClient,
  MAX_BOXD_SCREENSHOT_BYTES,
  MAX_BOXD_STREAM_LINE_BYTES,
} from '../src/box/client/boxd.js';
import { BoxdError } from '../src/box/boxd-types.js';
import { TryCuaDriverClient } from '../src/box/trycua-driver-client.js';
import { fetchUpstreamImageDigest } from '../src/box/updater/registry.js';
import { AttachmentService } from '../src/server/attachments.js';
import {
  MAX_TTS_AUDIO_BYTES,
  streamRawAudioResponse,
  streamTtsResponseToChunks,
} from '../src/server/external-services/tts-audio.js';
import { HostDatabase } from '../src/storage/db.js';
import { HttpError } from '../src/util/http.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeTempDb(agentId = 'bot-w37'): { dir: string; db: HostDatabase } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w37-'));
  const db = new HostDatabase(dir);
  const now = Date.now();
  db.db
    .prepare(
      "INSERT INTO users (id, username, display_name, password_hash, role, created_at_ms, updated_at_ms) VALUES ('u1', 'u1', 'User 1', 'hash', 'admin', ?, ?)",
    )
    .run(now, now);
  db.db
    .prepare(
      "INSERT INTO agents (id, name, owner_user_id, is_group, created_at_ms, updated_at_ms) VALUES (?, 'Bot W37', 'u1', 0, ?, ?)",
    )
    .run(agentId, now, now);
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db };
}

describe('Wave 37A Host Storage/Box/Media P2 hardening', () => {
  it('1. escapes LIKE wildcards and caps query tokens in SearchIndex', () => {
    const { db } = makeTempDb('bot-like');
    // Force LIKE fallback path for both messages and media
    (db.search as unknown as { ftsAvailable: boolean }).ftsAvailable = false;

    db.appendTranscriptEntry('bot-like', {
      kind: 'message',
      id: 'm-literal-pct',
      role: 'user',
      content: 'CPU usage hit 100% today',
      timestampMs: 1_700_000_001_000,
    });
    db.appendTranscriptEntry('bot-like', {
      kind: 'message',
      id: 'm-wildcard-pct',
      role: 'user',
      content: 'CPU usage hit 100X today',
      timestampMs: 1_700_000_002_000,
    });
    db.appendTranscriptEntry('bot-like', {
      kind: 'message',
      id: 'm-literal-underscore',
      role: 'user',
      content: 'check foo_bar setting',
      timestampMs: 1_700_000_003_000,
    });
    db.appendTranscriptEntry('bot-like', {
      kind: 'message',
      id: 'm-wildcard-underscore',
      role: 'user',
      content: 'check fooXbar setting',
      timestampMs: 1_700_000_004_000,
    });
    db.appendTranscriptEntry('bot-like', {
      kind: 'message',
      id: 'm-literal-slash',
      role: 'user',
      content: 'path C:\\temp\\log.txt',
      timestampMs: 1_700_000_005_000,
    });

    const agents = new Map([['bot-like', 'Bot W37']]);

    const pctRes = db.search.searchMessages({
      agentNamesById: agents,
      query: '100%',
      limit: 10,
      cursorOffset: 0,
    });
    expect(pctRes.matches.map((m) => m.entryId)).toEqual(['m-literal-pct']);

    const underscoreRes = db.search.searchMessages({
      agentNamesById: agents,
      query: 'foo_bar',
      limit: 10,
      cursorOffset: 0,
    });
    expect(underscoreRes.matches.map((m) => m.entryId)).toEqual(['m-literal-underscore']);

    const slashRes = db.search.searchMessages({
      agentNamesById: agents,
      query: 'c:\\temp',
      limit: 10,
      cursorOffset: 0,
    });
    expect(slashRes.matches.map((m) => m.entryId)).toEqual(['m-literal-slash']);

    // Media LIKE escaping
    const insAtt = db.db.prepare(
      `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
       VALUES (?, 'bot-like', 'u1', ?, ?, 'text/plain', 10, ?, ?)`,
    );
    insAtt.run('att-pct', 'report_100%.txt', '/tmp/report_100%.txt', 'h1', 1_700_000_001_000);
    insAtt.run('att-no-pct', 'report_100X.txt', '/tmp/report_100X.txt', 'h2', 1_700_000_002_000);

    const mediaRes = db.search.searchMedia({
      allowedAgentIds: ['bot-like'],
      query: '100%',
      limit: 10,
      cursorOffset: 0,
    });
    expect(mediaRes.items.map((i) => i.entryId)).toEqual(['att-pct']);

    // Multi-thousand-token search input must not trigger SQLite expression-depth error
    const hugeQuery = Array.from({ length: 3000 }, (_, i) => `tok${i}`).join(' ');
    expect(() =>
      db.search.searchMessages({
        agentNamesById: agents,
        query: hugeQuery,
        limit: 10,
        cursorOffset: 0,
      }),
    ).not.toThrow();
    expect(() =>
      db.search.searchMedia({
        allowedAgentIds: ['bot-like'],
        query: hugeQuery,
        limit: 10,
        cursorOffset: 0,
      }),
    ).not.toThrow();
  });

  it('2. bounds BoxdClient.execStream lines, cancels reader on early return, and bounds screenshot()', async () => {
    // 2a. Early return cancels underlying stream reader
    let cancelled = false;
    let reads = 0;
    const streamBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads += 1;
        controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ n: reads })}\n`));
      },
      cancel() {
        cancelled = true;
      },
    });
    const clientEarly = new BoxdClient(
      { execBaseUrl: 'http://boxd.local', windowBaseUrl: 'http://boxd.local' },
      vi.fn(async () => new Response(streamBody, { status: 200 })) as unknown as typeof fetch,
    );
    for await (const ev of clientEarly.execStream({ command: 'echo hi' })) {
      expect(ev.n).toBe(1);
      break;
    }
    expect(cancelled).toBe(true);

    // 2b. Oversized single line without newline throws BoxdError(413, 'too_large')
    let hugeCancelled = false;
    const hugeStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_BOXD_STREAM_LINE_BYTES + 64).fill(0x61));
      },
      cancel() {
        hugeCancelled = true;
      },
    });
    const clientHugeLine = new BoxdClient(
      { execBaseUrl: 'http://boxd.local', windowBaseUrl: 'http://boxd.local' },
      vi.fn(async () => new Response(hugeStream, { status: 200 })) as unknown as typeof fetch,
    );
    const iter = clientHugeLine.execStream({ command: 'yes' })[Symbol.asyncIterator]();
    await expect(iter.next()).rejects.toMatchObject({
      status: 413,
      code: 'too_large',
    });
    expect(hugeCancelled).toBe(true);

    // 2c. screenshot() rejects oversized stream body without Content-Length
    const hugeScreenshot = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new Uint8Array(1024 * 1024);
        for (let i = 0; i < MAX_BOXD_SCREENSHOT_BYTES / chunk.byteLength + 1; i++) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    });
    const clientScreen = new BoxdClient(
      { execBaseUrl: 'http://boxd.local', windowBaseUrl: 'http://boxd.local' },
      vi.fn(async () => new Response(hugeScreenshot, { status: 200 })) as unknown as typeof fetch,
    );
    await expect(clientScreen.screenshot()).rejects.toBeInstanceOf(BoxdError);

    // 2d. screenshot() fast-rejects oversized Content-Length
    let clCancelled = false;
    const clBody = new ReadableStream<Uint8Array>({
      cancel() {
        clCancelled = true;
      },
    });
    const clientCl = new BoxdClient(
      { execBaseUrl: 'http://boxd.local', windowBaseUrl: 'http://boxd.local' },
      vi.fn(
        async () =>
          new Response(clBody, {
            status: 200,
            headers: { 'content-length': String(MAX_BOXD_SCREENSHOT_BYTES + 1) },
          }),
      ) as unknown as typeof fetch,
    );
    await expect(clientCl.screenshot()).rejects.toMatchObject({ status: 413, code: 'too_large' });
    expect(clCancelled).toBe(true);
  });

  it('3. pins DNS, rejects redirects, and bounds token JSON in fetchUpstreamImageDigest', async () => {
    const expectedDigest = 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    let tokenMode: 'ok' | 'redirect' | 'oversized' = 'ok';
    const srv = http.createServer((req, res) => {
      if (req.url?.startsWith('/v2/')) {
        if (req.headers.authorization === 'Bearer pinned-tok') {
          res.writeHead(200, { 'docker-content-digest': expectedDigest });
          res.end();
          return;
        }
        const addr = srv.address() as { port: number };
        res.writeHead(401, {
          'www-authenticate': `Bearer realm="http://127.0.0.1:${addr.port}/token",service="local",scope="repo:pull"`,
        });
        res.end();
        return;
      }
      if (req.url?.startsWith('/token')) {
        if (tokenMode === 'redirect') {
          res.writeHead(302, { location: 'http://127.0.0.1:1/evil' });
          res.end();
          return;
        }
        if (tokenMode === 'oversized') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ token: 'x'.repeat(1_200_000) }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ token: 'pinned-tok' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve());
        }),
    );
    const { port } = srv.address() as { port: number };
    const registryBaseOverride = `http://127.0.0.1:${port}`;

    // Happy path with non-custom global fetch (exercises createPinnedFetch + bounded JSON read)
    const okRes = await fetchUpstreamImageDigest('rokbot/box:local', undefined, {
      registryBaseOverride,
    });
    expect(okRes.digest).toBe(expectedDigest);

    // 302 redirect on tokenUrl rejected
    tokenMode = 'redirect';
    await expect(
      fetchUpstreamImageDigest('rokbot/box:local', undefined, { registryBaseOverride }),
    ).rejects.toThrow(/redirect/i);

    // Oversized token JSON rejected
    tokenMode = 'oversized';
    await expect(
      fetchUpstreamImageDigest('rokbot/box:local', undefined, { registryBaseOverride }),
    ).rejects.toThrow(/exceeds maximum size/i);
  });

  it('4. unrefs request timeout timers in TryCuaDriverClient.sendRequest', async () => {
    const fakeSpawn = ((_bin: string, _args: string[]) => {
      const proc = new EventEmitter() as EventEmitter & {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        kill: () => boolean;
      };
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.kill = () => {
        queueMicrotask(() => proc.emit('exit', 0, 'SIGTERM'));
        return true;
      };
      let buf = '';
      proc.stdin.on('data', (chunk) => {
        buf += String(chunk);
        let nl = buf.indexOf('\n');
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          nl = buf.indexOf('\n');
          if (!line) continue;
          const msg = JSON.parse(line) as { id?: number; method: string };
          if (msg.method === 'initialize') {
            proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
          } else if (msg.method === 'tools/list') {
            proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } })}\n`);
          }
        }
      });
      return proc as unknown as ReturnType<typeof spawn>;
    }) as unknown as typeof spawn;

    const unrefSpy = vi.fn();
    const origSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...args: unknown[]) => void, ms?: number) => {
      const handle = origSetTimeout(fn, ms);
      const origUnref = handle.unref?.bind(handle);
      handle.unref = () => {
        unrefSpy();
        return origUnref ? origUnref() : handle;
      };
      return handle;
    }) as typeof setTimeout);

    const client = new TryCuaDriverClient('/usr/bin/true', {
      spawnImpl: fakeSpawn,
      initTimeoutMs: 5000,
    });
    cleanups.push(() => client.dispose());
    await client.ensureReady();
    expect(unrefSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('5. bounds non-audio error reads and isOtherCompressed accumulation in tts-audio.ts', async () => {
    // 5a. Non-audio error stream does not read unboundedly to EOF
    let chunksPulled = 0;
    let errorStreamCancelled = false;
    const hugeErrorStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        controller.enqueue(new TextEncoder().encode('<html>error '.padEnd(16 * 1024, 'x')));
        if (chunksPulled >= 100) controller.close();
      },
      cancel() {
        errorStreamCancelled = true;
      },
    });
    const rawIter = streamRawAudioResponse(
      new Response(hugeErrorStream, { status: 200, headers: { 'content-type': 'text/html' } }),
    )[Symbol.asyncIterator]();
    await expect(rawIter.next()).rejects.toThrow(/TTS returned non-audio response/);
    expect(errorStreamCancelled).toBe(true);
    expect(chunksPulled).toBeLessThan(10);

    let chunksPulled2 = 0;
    let errorStream2Cancelled = false;
    const hugeJsonStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled2 += 1;
        controller.enqueue(new TextEncoder().encode('{"error":"bad"}'.padEnd(16 * 1024, ' ')));
        if (chunksPulled2 >= 100) controller.close();
      },
      cancel() {
        errorStream2Cancelled = true;
      },
    });
    const ttsIter = streamTtsResponseToChunks(
      new Response(hugeJsonStream, { status: 200, headers: { 'content-type': 'application/json' } }),
    )[Symbol.asyncIterator]();
    await expect(ttsIter.next()).rejects.toThrow(/TTS returned non-audio response/);
    expect(errorStream2Cancelled).toBe(true);
    expect(chunksPulled2).toBeLessThan(10);

    // 5b. isOtherCompressed (audio/ogg with transcodeCompressedToPcm: false) enforces MAX_TTS_AUDIO_BYTES
    const oggHeader = Buffer.from('OggS\x00\x02\x00\x00\x00\x00\x00\x00\x00\x00\x01\x00\x00\x00');
    let sent = 0;
    const hugeOgg = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent === 0) {
          sent += oggHeader.length;
          controller.enqueue(oggHeader);
          return;
        }
        const chunk = new Uint8Array(1024 * 1024);
        sent += chunk.byteLength;
        controller.enqueue(chunk);
        if (sent > MAX_TTS_AUDIO_BYTES + 2 * 1024 * 1024) controller.close();
      },
    });
    const oggIter = streamTtsResponseToChunks(
      new Response(hugeOgg, { status: 200, headers: { 'content-type': 'audio/ogg' } }),
      { transcodeCompressedToPcm: false },
    )[Symbol.asyncIterator]();
    await expect(oggIter.next()).rejects.toThrow(/exceeds maximum size/i);
  });

  it('6. rejects symlinks inside AttachmentService.resolveLibraryFile', () => {
    const { dir, db } = makeTempDb('bot-lib');
    const svc = new AttachmentService(db);

    const libDir = path.join(dir, 'agents', 'bot-lib', 'library');
    fs.mkdirSync(libDir, { recursive: true });

    const regularFile = path.join(libDir, 'notes.txt');
    fs.writeFileSync(regularFile, 'hello library');
    const resolved = svc.resolveLibraryFile('bot-lib', 'notes.txt');
    expect(resolved.size).toBe(13);
    expect(resolved.name).toBe('notes.txt');

    // Valid symlink pointing to an external secret file
    const outsideFile = path.join(dir, 'secret.txt');
    fs.writeFileSync(outsideFile, 'top-secret');
    fs.symlinkSync(outsideFile, path.join(libDir, 'leak.txt'));
    expect(() => svc.resolveLibraryFile('bot-lib', 'leak.txt')).toThrow(HttpError);
    expect(() => svc.resolveLibraryFile('bot-lib', 'leak.txt')).toThrow(/symlinks are forbidden/i);

    // Broken symlink is also rejected as symlink rather than treated as missing
    fs.symlinkSync(path.join(dir, 'missing-target.txt'), path.join(libDir, 'broken.txt'));
    expect(() => svc.resolveLibraryFile('bot-lib', 'broken.txt')).toThrow(/symlinks are forbidden/i);
  });
});
