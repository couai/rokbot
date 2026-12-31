import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildRunLiveActivitySnapshot } from '@rokbot/protocol';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { deliverOutboundWebhook } from '../src/kernel/webhooks.js';
import { PushDispatcher } from '../src/notifications/push.js';
import { HostDatabase } from '../src/storage/db.js';

const cleanups: Array<() => Promise<void> | void> = [];
const origFetch = globalThis.fetch;

afterEach(async () => {
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function createTempDb(): HostDatabase {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w27c-ssrf-'));
  const db = new HostDatabase(dir);
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return db;
}

function mockHttpsRequestPinnedCapture(
  handler: (url: URL, opts: https.RequestOptions, body: string) => {
    status: number;
    headers?: Record<string, string>;
    body: string;
  },
) {
  const captured: Array<{
    url: string;
    method?: string;
    pinnedAddresses: Array<{ address: string; family?: number }>;
  }> = [];

  vi.spyOn(https, 'request').mockImplementation((urlInput, opts, cb) => {
    const urlObj = urlInput instanceof URL ? urlInput : new URL(String(urlInput));
    const reqOpts = (opts ?? {}) as https.RequestOptions;
    const pinnedAddresses: Array<{ address: string; family?: number }> = [];
    if (typeof reqOpts.lookup === 'function') {
      reqOpts.lookup(urlObj.hostname, { all: true } as never, (_err, addrs) => {
        if (Array.isArray(addrs)) {
          for (const a of addrs) pinnedAddresses.push({ address: a.address, family: a.family });
        }
      });
    }
    captured.push({ url: urlObj.toString(), method: reqOpts.method, pinnedAddresses });

    const chunks: Buffer[] = [];
    const req = new EventEmitter() as http.ClientRequest & {
      write: (chunk: unknown) => boolean;
      end: (chunk?: unknown) => void;
    };
    req.write = (chunk: unknown) => {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    };
    req.end = (chunk?: unknown) => {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      const reply = handler(urlObj, reqOpts, Buffer.concat(chunks).toString('utf8'));
      const buf = Buffer.from(reply.body);
      const readable = Readable.from(buf.byteLength > 0 ? [buf] : []);
      const res = Object.assign(readable, {
        statusCode: reply.status,
        headers: reply.headers ?? { 'content-type': 'application/json' },
      });
      (cb as (r: http.IncomingMessage) => void)(res as unknown as http.IncomingMessage);
    };
    return req;
  });

  return captured;
}

describe('Wave 27C: PushDispatcher & kernel/webhooks SSRF DNS-pinning and redirect hardening', () => {
  it('PushDispatcher pins DNS via createPinnedFetch on native fetch across APNs, UnifiedPush, Webhook, and FCM, and blocks DNS rebinding', async () => {
    const db = createTempDb();
    const unpinnedSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected unpinned fetch'));
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    const captured = mockHttpsRequestPinnedCapture(() => ({
      status: 200,
      body: JSON.stringify({ ok: true }),
    }));

    // Lookup returns public IP on first call, would rebind to 127.0.0.1 if re-resolved on socket connect
    let lookupCalls = 0;
    const pinnedRebindLookup = async () => {
      lookupCalls += 1;
      return [{ address: '93.184.216.34', family: 4 }];
    };

    const pinnedDispatcher = new PushDispatcher(db, undefined, pinnedRebindLookup);

    const apnsRes = await pinnedDispatcher.dispatchToDeviceConfig(
      { provider: 'apns', deviceToken: 'devtok-1', keyId: 'K1', teamId: 'T1', privateKey: pem },
      { title: 'Alert', body: 'Hello APNs' },
    );
    expect(apnsRes.delivered).toBe(true);
    expect(apnsRes.statusCode).toBe(200);

    const snapshot = buildRunLiveActivitySnapshot({
      agentId: 'main',
      agentName: 'RokBot',
      phase: 'tool',
      done: 1,
      total: 2,
      isRunning: true,
      startedAtMs: Date.now(),
    });
    const laRes = await pinnedDispatcher.dispatchApnsLiveActivity(
      { token: 'livetok-1', keyId: 'K1', teamId: 'T1', privateKey: pem },
      { event: 'update', snapshot },
    );
    expect(laRes.delivered).toBe(true);

    const upRes = await pinnedDispatcher.dispatchToDeviceConfig(
      { provider: 'unifiedpush', endpoint: 'https://up.example.test/push/abc' },
      { title: 'Alert', body: 'Hello UP' },
    );
    expect(upRes.delivered).toBe(true);

    const whRes = await pinnedDispatcher.dispatchToDeviceConfig(
      { provider: 'webhook', webhookUrl: 'https://wh.example.test/push' },
      { title: 'Alert', body: 'Hello WH' },
    );
    expect(whRes.delivered).toBe(true);

    const fcmRes = await pinnedDispatcher.dispatchToDeviceConfig(
      { provider: 'fcm', deviceToken: 'fcm-1', projectId: 'proj-1', accessToken: 'tok-1' },
      { title: 'Alert', body: 'Hello FCM' },
    );
    expect(fcmRes.delivered).toBe(true);

    expect(unpinnedSpy).not.toHaveBeenCalled();
    expect(lookupCalls).toBe(5);
    expect(captured).toHaveLength(5);
    expect(captured.every((c) => c.pinnedAddresses[0]?.address === '93.184.216.34')).toBe(true);

    // DNS rebinding to private / loopback / metadata IP is rejected before any network call
    for (const blockedIp of ['127.0.0.1', '169.254.169.254', '10.0.0.5']) {
      const callsBefore = captured.length;
      const blockedDispatcher = new PushDispatcher(db, undefined, async () => [{ address: blockedIp, family: 4 }]);

      const blockedUp = await blockedDispatcher.dispatchToDeviceConfig(
        { provider: 'unifiedpush', endpoint: 'https://rebind.example.test/up' },
        { title: 'T', body: 'B' },
      );
      expect(blockedUp.delivered).toBe(false);
      expect(blockedUp.configured).toBe(false);
      expect(blockedUp.error).toMatch(/SSRF blocked/i);

      const blockedWh = await blockedDispatcher.dispatchToDeviceConfig(
        { provider: 'webhook', webhookUrl: 'https://rebind.example.test/wh' },
        { title: 'T', body: 'B' },
      );
      expect(blockedWh.delivered).toBe(false);
      expect(blockedWh.configured).toBe(false);
      expect(blockedWh.error).toMatch(/SSRF blocked/i);

      const blockedApns = await blockedDispatcher.dispatchToDeviceConfig(
        { provider: 'apns', deviceToken: 'devtok-1', keyId: 'K1', teamId: 'T1', privateKey: pem },
        { title: 'T', body: 'B' },
      );
      expect(blockedApns.delivered).toBe(false);
      expect(blockedApns.error).toMatch(/SSRF blocked/i);

      expect(captured).toHaveLength(callsBefore);
    }

    // Custom mock fetchImpl still rejects DNS rebinding when lookupFn is provided
    const mockFetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    const customBlocked = new PushDispatcher(
      db,
      mockFetchSpy as unknown as FetchLike,
      async () => [{ address: '169.254.169.254', family: 4 }],
    );
    const customBlockedRes = await customBlocked.dispatchToDeviceConfig(
      { provider: 'unifiedpush', endpoint: 'https://rebind.example.test/up' },
      { title: 'T', body: 'B' },
    );
    expect(customBlockedRes.delivered).toBe(false);
    expect(customBlockedRes.error).toMatch(/SSRF blocked/i);
    expect(mockFetchSpy).not.toHaveBeenCalled();
  });

  it('PushDispatcher fails closed on 3xx redirects for both native pinned transport and custom mock fetchImpl', async () => {
    const db = createTempDb();
    const unpinnedSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected unpinned fetch'));
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    mockHttpsRequestPinnedCapture(() => ({
      status: 302,
      headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      body: '',
    }));

    const nativeDispatcher = new PushDispatcher(db, undefined, async () => [{ address: '93.184.216.34', family: 4 }]);
    const upRedir = await nativeDispatcher.dispatchToDeviceConfig(
      { provider: 'unifiedpush', endpoint: 'https://redir.example.test/up' },
      { title: 'T', body: 'B' },
    );
    expect(upRedir.delivered).toBe(false);
    expect(upRedir.error).toMatch(/unexpected redirect \(HTTP 302\)/i);

    const apnsRedir = await nativeDispatcher.dispatchToDeviceConfig(
      { provider: 'apns', deviceToken: 'devtok-1', keyId: 'K1', teamId: 'T1', privateKey: pem },
      { title: 'T', body: 'B' },
    );
    expect(apnsRedir.delivered).toBe(false);
    expect(apnsRedir.error).toMatch(/unexpected redirect \(HTTP 302\)/i);
    expect(unpinnedSpy).not.toHaveBeenCalled();

    // Custom mock fetchImpl ignoring redirect: 'error' and returning 307 directly is still rejected
    const silent307Fetch: FetchLike = async () =>
      new Response('', { status: 307, headers: { Location: 'http://169.254.169.254/' } });
    const mockDispatcher = new PushDispatcher(
      db,
      silent307Fetch,
      async () => [{ address: '93.184.216.34', family: 4 }],
    );
    const mockUpRedir = await mockDispatcher.dispatchToDeviceConfig(
      { provider: 'unifiedpush', endpoint: 'https://redir.example.test/up' },
      { title: 'T', body: 'B' },
    );
    expect(mockUpRedir.delivered).toBe(false);
    expect(mockUpRedir.error).toMatch(/unexpected redirect \(HTTP 307\)/i);
  });

  it('deliverOutboundWebhook pins DNS via createPinnedFetch, blocks rebinding/3xx redirects, and bounds response reading', async () => {
    const db = createTempDb();
    const unpinnedSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected unpinned fetch'));

    const received: Array<{ url: string; host?: string; body: string }> = [];
    const secretHits: string[] = [];
    let largeChunksEmitted = 0;
    let largeStreamAborted = false;

    const srv = http.createServer(async (req, res) => {
      const reqUrl = req.url ?? '/';
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = Buffer.concat(chunks).toString('utf8');

      if (reqUrl === '/redirect-302') {
        res.writeHead(302, { Location: `http://127.0.0.1:${port}/secret` });
        res.end();
        return;
      }
      if (reqUrl === '/secret') {
        secretHits.push(reqUrl);
        res.writeHead(200);
        res.end('leaked');
        return;
      }
      if (reqUrl === '/huge-chunked') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.on('close', () => {
          largeStreamAborted = true;
        });
        const sendChunk = () => {
          if (res.destroyed || largeChunksEmitted >= 40) {
            if (!res.writableEnded) res.end();
            return;
          }
          largeChunksEmitted += 1;
          res.write(Buffer.alloc(16 * 1024, 0x41));
          setImmediate(sendChunk);
        };
        sendChunk();
        return;
      }

      received.push({ url: reqUrl, host: req.headers.host, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as { port: number }).port;
    cleanups.push(() => {
      srv.closeAllConnections?.();
      return new Promise<void>((resolve) => srv.close(() => resolve()));
    });

    const hookId = 'wh-w27-1';
    db.db
      .prepare(
        `INSERT INTO webhooks (id, agent_id, name, target_url, secret, enabled, created_at_ms)
         VALUES (?, NULL, 'W27 Hook', ?, 'sec-w27', 1, ?)`,
      )
      .run(hookId, `http://pinned.example.test:${port}/hook`, Date.now());

    // 1. Pinned native transport connects to first lookup IP (127.0.0.1) without re-resolving or calling globalThis.fetch
    let lookupCalls = 0;
    const pinnedRes = await deliverOutboundWebhook(
      db,
      { id: hookId, target_url: `http://pinned.example.test:${port}/hook`, secret: 'sec-w27' },
      'reply.completed',
      { ok: true },
      undefined,
      {
        allowLocalhost: true,
        lookupFn: async () => {
          lookupCalls += 1;
          return lookupCalls === 1 ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '169.254.169.254', family: 4 }];
        },
      },
    );
    expect(pinnedRes.ok).toBe(true);
    expect(pinnedRes.statusCode).toBe(200);
    expect(lookupCalls).toBe(1);
    expect(received).toHaveLength(1);
    expect(received[0]?.host).toBe(`pinned.example.test:${port}`);
    expect(unpinnedSpy).not.toHaveBeenCalled();

    // 2. DNS rebinding to metadata / private / loopback IP is blocked before any socket connect
    const rebindRes = await deliverOutboundWebhook(
      db,
      { id: hookId, target_url: 'https://rebind.example.test/hook', secret: 'sec-w27' },
      'reply.completed',
      { ok: true },
      undefined,
      {
        allowLocalhost: false,
        lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
      },
    );
    expect(rebindRes.ok).toBe(false);
    expect(rebindRes.statusCode).toBe(0);
    expect(rebindRes.error).toMatch(/SSRF blocked/i);
    expect(unpinnedSpy).not.toHaveBeenCalled();

    // 3. Real 302 redirect on pinned native transport fails closed without hitting /secret
    const redirRes = await deliverOutboundWebhook(
      db,
      { id: hookId, target_url: `http://pinned.example.test:${port}/redirect-302`, secret: 'sec-w27' },
      'reply.completed',
      { ok: true },
      undefined,
      { allowLocalhost: true, lookupFn: async () => [{ address: '127.0.0.1', family: 4 }] },
    );
    expect(redirRes.ok).toBe(false);
    expect(redirRes.statusCode).toBe(0);
    expect(redirRes.error).toMatch(/unexpected redirect \(HTTP 302\)/i);
    expect(secretHits).toHaveLength(0);

    // 4. Custom mock fetchImpl returning 307 directly is still rejected and records failure
    const silent307Fetch: FetchLike = async () =>
      new Response('', { status: 307, headers: { Location: 'http://169.254.169.254/' } });
    const mockRedirRes = await deliverOutboundWebhook(
      db,
      { id: hookId, target_url: 'https://hooks.example.test/redir', secret: 'sec-w27' },
      'reply.completed',
      { ok: true },
      silent307Fetch,
      { lookupFn: async () => [{ address: '93.184.216.34', family: 4 }] },
    );
    expect(mockRedirRes.ok).toBe(false);
    expect(mockRedirRes.statusCode).toBe(0);
    expect(mockRedirRes.error).toMatch(/unexpected redirect \(HTTP 307\)/i);

    // 5. Oversized chunked response (> 64 KiB) is cancelled early via readBoundedResponseText
    const hugeRes = await deliverOutboundWebhook(
      db,
      { id: hookId, target_url: `http://pinned.example.test:${port}/huge-chunked`, secret: 'sec-w27' },
      'reply.completed',
      { ok: true },
      undefined,
      { allowLocalhost: true, lookupFn: async () => [{ address: '127.0.0.1', family: 4 }] },
    );
    expect(hugeRes.ok).toBe(true);
    expect(hugeRes.statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 30));
    expect(largeStreamAborted || largeChunksEmitted < 40).toBe(true);
  });
});
