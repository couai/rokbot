import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostLocalBoxClient } from '../src/box/host-local-box.js';
import {
  computeRetryBackoffMs,
  createCooperativeToolSignal,
  isRetryableRateLimitOrOverload,
  raceWithAbort,
  resolveMaxRetryAfterMs,
  resolveMaxTransientRetries,
  resolveRetryBudget,
} from '../src/kernel/engine/index.js';
import { HostServer } from '../src/server/app.js';
import {
  sliceEndUtf16Safe,
  truncateHeadTailUtf16Safe,
  truncateUtf16Safe,
  truncateUtf8BytesSafe,
} from '../src/util/text-safe.js';

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('harness v3 reliability: UTF-16 safety, cooperative abort/timeout, dual-channel retry', () => {
  it('truncates emoji and CJK Ext-B strings without creating lone UTF-16 surrogates', () => {
    const sample = 'abc🚀𠮷def👨‍👩‍👧‍👦xyz';
    for (let limit = 0; limit <= sample.length + 2; limit++) {
      const head = truncateUtf16Safe(sample, limit);
      const tail = sliceEndUtf16Safe(sample, limit);
      expect(hasLoneSurrogate(head)).toBe(false);
      expect(hasLoneSurrogate(tail)).toBe(false);
      expect(head.length).toBeLessThanOrEqual(limit);
      expect(tail.length).toBeLessThanOrEqual(limit);
    }
    const ht = truncateHeadTailUtf16Safe(sample, 4, 4, '...');
    expect(hasLoneSurrogate(ht)).toBe(false);
    expect(ht).toContain('...');

    for (let bytes = 0; bytes <= Buffer.byteLength(sample, 'utf8') + 2; bytes++) {
      const b = truncateUtf8BytesSafe(sample, bytes);
      expect(hasLoneSurrogate(b)).toBe(false);
      expect(Buffer.byteLength(b, 'utf8')).toBeLessThanOrEqual(bytes);
    }
  });

  it('aborts hanging HostLocalBoxClient.exec promptly and enforces raceWithAbort timeout', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-hv3-abort-'));
    const wsDir = path.join(tmp, 'ws');
    const dataDir = path.join(tmp, 'host-data');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const client = new HostLocalBoxClient({
      agentId: 'main',
      workspaceRoot: wsDir,
      agentHomeDir: wsDir,
      allowedRoots: [wsDir],
      fullFs: false,
      guiEnabled: false,
      vncAvailable: false,
      blockedPaths: [],
      hostDataDir: dataDir,
    });

    const ac = new AbortController();
    const start = Date.now();
    setTimeout(() => ac.abort(new Error('user stopped')), 120);
    const res = await client.exec({ cmd: 'sleep 30', timeoutMs: 20_000 }, ac.signal);
    const elapsed = Date.now() - start;
    expect(res.cancelled).toBe(true);
    expect(elapsed).toBeLessThan(3_000);

    // Cooperative signal timeout rejects hung promises cleanly
    const coop = createCooperativeToolSignal(undefined, 60, 'Hung plugin');
    try {
      await expect(
        raceWithAbort(new Promise(() => {}), coop.signal, 'Hung plugin'),
      ).rejects.toThrow(/Hung plugin/);
      expect(coop.timedOut()).toBe(true);
    } finally {
      coop.dispose();
    }
  });

  it('uses interactive fast-failover vs background Retry-After budgets correctly', async () => {
    expect(resolveRetryBudget('chat')).toBe('interactive');
    expect(resolveRetryBudget('cron')).toBe('background');
    expect(resolveRetryBudget('subagent')).toBe('background');
    expect(resolveRetryBudget('chat', 'background')).toBe('background');

    expect(resolveMaxRetryAfterMs('interactive')).toBe(3_000);
    expect(resolveMaxRetryAfterMs('background')).toBe(30_000);
    expect(resolveMaxTransientRetries('interactive')).toBe(1);
    expect(resolveMaxTransientRetries('background')).toBe(3);

    expect(
      isRetryableRateLimitOrOverload({ status: 429, retryable: true, isQuotaErr: false }),
    ).toBe(true);
    expect(
      isRetryableRateLimitOrOverload({ status: 429, retryable: true, isQuotaErr: true }),
    ).toBe(false);
    expect(
      computeRetryBackoffMs({ attempt: 0, retryAfterMs: 10_000, budget: 'interactive' }),
    ).toBe(3_000);
    expect(
      computeRetryBackoffMs({ attempt: 0, retryAfterMs: 10_000, budget: 'background' }),
    ).toBe(10_000);

    // Multi-candidate fallback fails over immediately on 429 without long sleep
    let calls: string[] = [];
    const srv = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { model?: string };
        calls.push(String(body.model ?? ''));
        if (body.model === 'model-primary') {
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '20' });
          res.end(JSON.stringify({ error: { message: 'rate limited', type: 'rate_limit_error' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'fallback ok' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const port = (srv.address() as { port: number }).port;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-hv3-retry-'));
    const server = new HostServer({
      dataDir: dir,
      host: '127.0.0.1',
      port: 0,
      forceDemoLlm: false,
      boxMode: 'none',
    });
    await server.start();
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    server.db.saveModelConfig({
      providers: [{ id: 'p1', name: 'P1', apiFormat: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k1' }],
      profiles: [
        { id: 'prof-1', name: 'Primary', providerId: 'p1', model: 'model-primary' },
        { id: 'prof-2', name: 'Fallback', providerId: 'p1', model: 'model-fallback' },
      ],
      defaultRoute: { profileId: 'prof-1', fallbacks: [{ profileId: 'prof-2' }] },
    });
    server.router.reloadFromDb();

    const t0 = Date.now();
    let text = '';
    for await (const { event } of server.router.streamWithFallback('main', {
      model: 'model-primary',
      messages: [{ role: 'user', content: 'hi' }],
      retryBudget: 'interactive',
    })) {
      if (event.type === 'text') text += event.delta;
    }
    expect(text).toBe('fallback ok');
    expect(calls).toEqual(['model-primary', 'model-fallback']);
    expect(Date.now() - t0).toBeLessThan(1_500);
  });
});
