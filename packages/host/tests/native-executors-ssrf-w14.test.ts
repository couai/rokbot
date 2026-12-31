import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearFeishuTenantTokenCache,
  executeDeclarativeHttpAction,
  executeFeishuTool,
  executeNativeConnectorTool,
  FEISHU_TENANT_TOKEN_CACHE_MAX_ENTRIES,
  testFeishuCredentials,
} from '../src/connectors/native-executors.js';
import type { FetchLike } from '../src/kernel/providers/types.js';

const cleanups: Array<() => Promise<void> | void> = [];

beforeEach(() => {
  clearFeishuTenantTokenCache();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearFeishuTenantTokenCache();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];

describe('native-executors SSRF pinning & feishuTenantTokenCache hardening (W14)', () => {
  it('executeDeclarativeHttpAction pins DNS via createPinnedFetch when using native fetch and rejects 3xx redirects', async () => {
    const seen: Array<{ url: string; host?: string; auth?: string }> = [];
    let redirectTargetHit = false;

    const srv = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      if (req.url === '/latest/meta-data/') {
        redirectTargetHit = true;
        res.writeHead(200);
        res.end('metadata-leak');
        return;
      }
      seen.push({
        url: req.url ?? '/',
        host: req.headers.host,
        auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, items: [{ id: 1 }] }));
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));

    // Native globalThis.fetch must NEVER be invoked when pinned fetch handles native transport
    const unpinnedSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected unpinned fetch'));

    // DNS lookup returns 127.0.0.1 first, then an unreachable IP if anything tries to re-resolve (TOCTOU)
    let dnsCalls = 0;
    const toctouLookup = async () => {
      dnsCalls += 1;
      return dnsCalls === 1 ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '192.0.2.1', family: 4 }];
    };

    const okRes = await executeDeclarativeHttpAction({
      action: {
        method: 'GET',
        urlTemplate: `http://rebind.example.test:${port}/api/items`,
        authPlacement: 'bearer',
      },
      args: {},
      config: {},
      token: 'decl-tok-1',
      fetchImpl: globalThis.fetch as unknown as FetchLike,
      lookupFn: toctouLookup,
      allowLocalhost: true,
    });

    expect(okRes.isError).toBe(false);
    expect(okRes.output).toEqual({ ok: true, items: [{ id: 1 }] });
    expect(dnsCalls).toBe(1);
    expect(unpinnedSpy).not.toHaveBeenCalled();
    expect(seen).toEqual([
      {
        url: '/api/items',
        host: `rebind.example.test:${port}`,
        auth: 'Bearer decl-tok-1',
      },
    ]);

    // 3xx redirect must be rejected by createPinnedFetch without following Location
    await expect(
      executeDeclarativeHttpAction({
        action: {
          method: 'GET',
          urlTemplate: `http://rebind.example.test:${port}/redirect`,
          authPlacement: 'bearer',
        },
        args: {},
        config: {},
        token: 'decl-tok-1',
        fetchImpl: globalThis.fetch as unknown as FetchLike,
        lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
        allowLocalhost: true,
      }),
    ).rejects.toThrow(/unexpected redirect/i);
    expect(redirectTargetHit).toBe(false);
    expect(unpinnedSpy).not.toHaveBeenCalled();
  });

  it('executeDeclarativeHttpAction blocks rebinding to private/loopback IPs and rejects silent 302s on custom fetchImpl', async () => {
    const mockFetch = vi.fn(async () => new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/' } }));

    const blocked = await executeDeclarativeHttpAction({
      action: { method: 'GET', urlTemplate: 'https://rebind.example.test/data' },
      args: {},
      config: {},
      token: 'sec-1',
      fetchImpl: mockFetch as unknown as FetchLike,
      lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
      allowLocalhost: false,
    });
    expect(blocked.isError).toBe(true);
    expect(JSON.stringify(blocked.output)).toMatch(/SSRF blocked/i);
    expect(mockFetch).not.toHaveBeenCalled();

    // Custom mock fetchImpl returning 302 directly (ignoring redirect: 'error') is still rejected
    await expect(
      executeDeclarativeHttpAction({
        action: {
          method: 'GET',
          urlTemplate: 'https://api.example.test/data',
          authPlacement: 'query',
          authHeaderName: 'api_key',
        },
        args: {},
        config: {},
        token: 'super-secret-token',
        fetchImpl: mockFetch as unknown as FetchLike,
        lookupFn: PUBLIC_DNS,
      }),
    ).rejects.toThrow(/unexpected redirect/i);
  });

  it('fetchJsonSafe pins resolved DNS on native fetch, blocks unsafe DNS, rejects 3xx, and scrubs Feishu appSecret', async () => {
    const unpinnedSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected unpinned fetch'));

    // 1. Unsafe DNS is blocked before any transport runs
    await expect(
      executeNativeConnectorTool({
        presetId: 'github',
        toolName: 'github_list_repos',
        args: {},
        creds: {},
        token: 'ghp_123',
        fetchImpl: globalThis.fetch as unknown as FetchLike,
        lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
      }),
    ).rejects.toThrow(/SSRF blocked/i);
    expect(unpinnedSpy).not.toHaveBeenCalled();

    // 2. Native fetch path routes through https.request with pinned lookup callback
    let capturedPinnedAddr: string | null = null;
    vi.spyOn(https, 'request').mockImplementation((_url, opts, cb) => {
      const reqOpts = opts as https.RequestOptions;
      if (typeof reqOpts.lookup === 'function') {
        reqOpts.lookup('api.github.com', { all: true } as never, (_err, addrs) => {
          const list = Array.isArray(addrs) ? addrs : [];
          capturedPinnedAddr = list[0]?.address ?? null;
        });
      }
      const req = new EventEmitter() as http.ClientRequest & { write: () => boolean; end: () => void };
      req.write = () => true;
      req.end = () => {
        const readable = Readable.from([Buffer.from(JSON.stringify([{ name: 'pinned-repo' }]))]);
        const res = Object.assign(readable, {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
        });
        (cb as (r: http.IncomingMessage) => void)(res as unknown as http.IncomingMessage);
      };
      return req;
    });

    let lookupCount = 0;
    const ghRes = await executeNativeConnectorTool({
      presetId: 'github',
      toolName: 'github_list_repos',
      args: {},
      creds: {},
      token: 'ghp_123',
      fetchImpl: globalThis.fetch as unknown as FetchLike,
      lookupFn: async () => {
        lookupCount += 1;
        return lookupCount === 1 ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '169.254.169.254', family: 4 }];
      },
    });
    expect(ghRes?.isError).toBe(false);
    expect(ghRes?.output).toEqual([{ name: 'pinned-repo' }]);
    expect(lookupCount).toBe(1);
    expect(capturedPinnedAddr).toBe('93.184.216.34');
    expect(unpinnedSpy).not.toHaveBeenCalled();

    // 3. Custom mock fetch returning 302 is rejected in fetchJsonSafe
    const redirectMock: FetchLike = async () =>
      new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1/' } });
    await expect(
      executeNativeConnectorTool({
        presetId: 'slack',
        toolName: 'slack_list_channels',
        args: {},
        creds: {},
        token: 'xoxb-123',
        fetchImpl: redirectMock,
        lookupFn: PUBLIC_DNS,
      }),
    ).rejects.toThrow(/unexpected redirect/i);

    // 4. Feishu appSecret is scrubbed from network errors
    const secretFailFetch: FetchLike = async () => {
      throw new Error('upstream failed with secret top_secret_feishu_key');
    };
    const check = await testFeishuCredentials(
      { region: 'feishu', appId: 'cli_err', appSecret: 'top_secret_feishu_key' },
      secretFailFetch,
      PUBLIC_DNS,
    );
    expect(check.ok).toBe(false);
    expect(check.message).toContain('[REDACTED]');
    expect(check.message).not.toContain('top_secret_feishu_key');
  });

  it('isolates feishuTenantTokenCache by sha256(appSecret) and region', async () => {
    const authBodies: Array<{ url: string; appId: string; appSecret: string }> = [];
    const seenAuthHeaders: string[] = [];

    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { app_id: string; app_secret: string };
        authBodies.push({ url, appId: parsed.app_id, appSecret: parsed.app_secret });
        if (parsed.app_secret === 'wrong-secret') {
          return Response.json({ code: 10014, msg: 'app secret invalid' }, { status: 400 });
        }
        return Response.json({
          code: 0,
          tenant_access_token: `tok:${url.includes('larksuite') ? 'lark' : 'feishu'}:${parsed.app_secret}`,
          expire: 7200,
        });
      }
      seenAuthHeaders.push(headers.get('authorization') ?? '');
      return Response.json({ code: 0, data: { items: [] } });
    };

    // 1. First call caches token for (feishu, app_1, secret_A)
    const r1 = await executeFeishuTool(
      'feishu_list_chats',
      {},
      { region: 'feishu', appId: 'app_1', appSecret: 'secret_A' },
      mockFetch,
      PUBLIC_DNS,
    );
    expect(r1?.isError).toBe(false);
    expect(authBodies).toHaveLength(1);
    expect(seenAuthHeaders[0]).toBe('Bearer tok:feishu:secret_A');

    // 2. Same appId + same secret_A -> cache hit
    const r2 = await executeFeishuTool(
      'feishu_list_chats',
      {},
      { region: 'feishu', appId: 'app_1', appSecret: 'secret_A' },
      mockFetch,
      PUBLIC_DNS,
    );
    expect(r2?.isError).toBe(false);
    expect(authBodies).toHaveLength(1);

    // 3. Same appId + WRONG secret -> must NOT reuse secret_A's cached token
    await expect(
      executeFeishuTool(
        'feishu_list_chats',
        {},
        { region: 'feishu', appId: 'app_1', appSecret: 'wrong-secret' },
        mockFetch,
        PUBLIC_DNS,
      ),
    ).rejects.toThrow(/Feishu auth failed/);
    expect(authBodies).toHaveLength(2);

    // 4. Same appId + rotated secret_B -> obtains fresh token for secret_B
    const r4 = await executeFeishuTool(
      'feishu_list_chats',
      {},
      { region: 'feishu', appId: 'app_1', appSecret: 'secret_B' },
      mockFetch,
      PUBLIC_DNS,
    );
    expect(r4?.isError).toBe(false);
    expect(authBodies).toHaveLength(3);
    expect(seenAuthHeaders[2]).toBe('Bearer tok:feishu:secret_B');

    // 5. Same appId + secret_A on lark region -> isolated by baseUrl
    const r5 = await executeFeishuTool(
      'feishu_list_chats',
      {},
      { region: 'lark', appId: 'app_1', appSecret: 'secret_A' },
      mockFetch,
      PUBLIC_DNS,
    );
    expect(r5?.isError).toBe(false);
    expect(authBodies).toHaveLength(4);
    expect(seenAuthHeaders[3]).toBe('Bearer tok:lark:secret_A');
  });

  it('enforces bounded LRU eviction and prunes expired entries in feishuTenantTokenCache', async () => {
    expect(FEISHU_TENANT_TOKEN_CACHE_MAX_ENTRIES).toBe(512);

    let authCalls = 0;
    let nextExpireSec = 7200;
    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        authCalls += 1;
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { app_id: string };
        return Response.json({
          code: 0,
          tenant_access_token: `tok-${parsed.app_id}-${authCalls}`,
          expire: nextExpireSec,
        });
      }
      return Response.json({ code: 0 });
    };

    // Fill cache to exact cap (512 entries: app_0 .. app_511)
    for (let i = 0; i < FEISHU_TENANT_TOKEN_CACHE_MAX_ENTRIES; i++) {
      const res = await testFeishuCredentials(
        { region: 'feishu', appId: `app_${i}`, appSecret: 'sec' },
        mockFetch,
        PUBLIC_DNS,
      );
      expect(res.ok).toBe(true);
    }
    expect(authCalls).toBe(512);

    // Touch app_0 (cache hit) so app_0 becomes most-recently-used and app_1 becomes least-recently-used
    await testFeishuCredentials({ region: 'feishu', appId: 'app_0', appSecret: 'sec' }, mockFetch, PUBLIC_DNS);
    expect(authCalls).toBe(512);

    // Insert app_512 -> should evict app_1 (LRU), NOT app_0
    await testFeishuCredentials({ region: 'feishu', appId: 'app_512', appSecret: 'sec' }, mockFetch, PUBLIC_DNS);
    expect(authCalls).toBe(513);

    // app_0 and app_512 are still cached
    await testFeishuCredentials({ region: 'feishu', appId: 'app_0', appSecret: 'sec' }, mockFetch, PUBLIC_DNS);
    await testFeishuCredentials({ region: 'feishu', appId: 'app_512', appSecret: 'sec' }, mockFetch, PUBLIC_DNS);
    expect(authCalls).toBe(513);

    // app_1 was evicted -> triggers new auth call
    await testFeishuCredentials({ region: 'feishu', appId: 'app_1', appSecret: 'sec' }, mockFetch, PUBLIC_DNS);
    expect(authCalls).toBe(514);

    // Expired entry pruning: fill with 10-minute tokens, advance time past refresh window, add 1 fresh entry
    clearFeishuTenantTokenCache();
    authCalls = 0;
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T00:00:00Z'));
    nextExpireSec = 600;
    for (let i = 0; i < 50; i++) {
      await testFeishuCredentials({ region: 'feishu', appId: `short_${i}`, appSecret: 'sec' }, mockFetch, PUBLIC_DNS);
    }
    expect(authCalls).toBe(50);

    // Advance 6 minutes (remaining TTL = 4 min <= 5 min refresh margin -> expired for cache)
    vi.advanceTimersByTime(6 * 60_000);
    nextExpireSec = 7200;
    await testFeishuCredentials({ region: 'feishu', appId: 'fresh_1', appSecret: 'sec' }, mockFetch, PUBLIC_DNS);
    expect(authCalls).toBe(51);

    // Re-checking short_0 must re-auth because it was pruned/expired; fresh_1 stays cached
    await testFeishuCredentials({ region: 'feishu', appId: 'fresh_1', appSecret: 'sec' }, mockFetch, PUBLIC_DNS);
    expect(authCalls).toBe(51);
    await testFeishuCredentials({ region: 'feishu', appId: 'short_0', appSecret: 'sec' }, mockFetch, PUBLIC_DNS);
    expect(authCalls).toBe(52);
  });
});
