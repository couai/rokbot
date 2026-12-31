import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectorsManager } from '../src/connectors/manager.js';
import { ConnectorAccounts } from '../src/connectors/manager/accounts.js';
import { McpTransport } from '../src/connectors/manager/mcp-transport.js';
import { OAuthPkceManager } from '../src/connectors/oauth.js';
import { StdioMcpPool } from '../src/connectors/stdio-pool.js';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { HostDatabase } from '../src/storage/db.js';
import type { DnsLookupFn } from '../src/util/ssrf.js';

const cleanups: Array<() => Promise<void> | void> = [];
const origFetch = globalThis.fetch;

afterEach(async () => {
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeTempDb(): { db: HostDatabase; adminId: string; memberId: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w22b-ssrf-'));
  const db = new HostDatabase(dir);
  const now = Date.now();
  const adminId = 'admin-w22b';
  const memberId = 'member-w22b';
  db.insertUser({
    id: adminId,
    username: 'admin',
    displayName: 'Admin',
    role: 'admin',
    passwordHash: 'hash',
    avatarDataUrl: null,
    createdAtMs: now,
    updatedAtMs: now,
  });
  db.insertUser({
    id: memberId,
    username: 'member',
    displayName: 'Member',
    role: 'member',
    passwordHash: 'hash',
    avatarDataUrl: null,
    createdAtMs: now,
    updatedAtMs: now,
  });
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { db, adminId, memberId };
}

function createMcpHarness(opts: {
  db: HostDatabase;
  fetchImpl?: FetchLike;
  lookupFn?: DnsLookupFn;
}) {
  const connectors = new ConnectorsManager(opts.db, {
    fetchImpl: opts.fetchImpl,
    lookupFn: opts.lookupFn,
  });
  const stdioPool = new StdioMcpPool({});
  cleanups.push(() => stdioPool.shutdownAll());
  const accounts = new ConnectorAccounts(
    opts.db,
    (id) => connectors.getConnector(id),
    () => {},
  );
  const transport = new McpTransport({
    db: opts.db,
    fetchImpl: opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike),
    lookupFn: opts.lookupFn,
    stdioPool,
    accounts,
    emitConnectorsChanged: () => {},
  });
  return { connectors, transport };
}

function mockHttpsRequestPinnedCapture(
  handler: (url: URL, opts: https.RequestOptions, body: string) => {
    status: number;
    headers?: Record<string, string>;
    body: string;
  },
) {
  const capturedLookups: Array<{ url: string; pinnedAddresses: Array<{ address: string; family?: number }> }> = [];
  vi.spyOn(https, 'request').mockImplementation((urlInput, opts, cb) => {
    const urlObj = urlInput instanceof URL ? urlInput : new URL(String(urlInput));
    const reqOpts = (opts ?? {}) as https.RequestOptions;
    const pinned: Array<{ address: string; family?: number }> = [];
    if (typeof reqOpts.lookup === 'function') {
      reqOpts.lookup(urlObj.hostname, { all: true } as never, (_err, addrs) => {
        if (Array.isArray(addrs)) {
          for (const a of addrs) pinned.push({ address: a.address, family: a.family });
        }
      });
    }
    capturedLookups.push({ url: urlObj.toString(), pinnedAddresses: pinned });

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
      const readable = Readable.from(reply.body ? [Buffer.from(reply.body)] : []);
      const res = Object.assign(readable, {
        statusCode: reply.status,
        headers: reply.headers ?? { 'content-type': 'application/json' },
      });
      (cb as (r: http.IncomingMessage) => void)(res as unknown as http.IncomingMessage);
    };
    return req;
  });
  return capturedLookups;
}

describe('Wave 22B: DNS-pinning SSRF & redirect hardening in McpTransport and OAuthPkceManager', () => {
  it('McpTransport pins DNS via createPinnedFetch on native fetch, blocks rebinding to 127.0.0.1/169.254.169.254, and rejects 3xx redirects', async () => {
    const { db, memberId } = makeTempDb();
    const unpinnedSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected unpinned fetch'));

    // 1. Tenant MCP: DNS resolves to public IP 93.184.216.34 first, would rebind to 127.0.0.1 / 169.254.169.254 on retry
    let dnsCalls = 0;
    const captured = mockHttpsRequestPinnedCapture((_url, _opts, rawBody) => {
      const rpc = JSON.parse(rawBody || '{}') as { id: string; method: string };
      if (rpc.method === 'initialize') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-pin-1' },
          body: JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-06-18' } }),
        };
      }
      return {
        status: 200,
        body: JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { pinned: true } }),
      };
    });

    const { connectors, transport } = createMcpHarness({
      db,
      lookupFn: async () => {
        dnsCalls += 1;
        if (dnsCalls <= 2) return [{ address: '93.184.216.34', family: 4 }];
        return [{ address: '127.0.0.1', family: 4 }];
      },
    });
    connectors.installConnector({
      id: 'tenant-rebind-mcp',
      name: 'Tenant Rebind MCP',
      kind: 'mcp-http',
      url: 'https://rebind.example.test/mcp',
      ownerUserId: memberId,
    });

    const res = await transport.jsonRpc('tenant-rebind-mcp', 'https://rebind.example.test/mcp', 'tools/call', {
      name: 'ping',
    });
    expect(res).toEqual({ pinned: true });
    expect(unpinnedSpy).not.toHaveBeenCalled();
    expect(captured.length).toBe(2);
    expect(captured.every((c) => c.pinnedAddresses[0]?.address === '93.184.216.34')).toBe(true);

    // 2. Subsequent call when DNS already rebound to 127.0.0.1 or 169.254.169.254 is blocked with 403
    await expect(
      transport.jsonRpc('tenant-rebind-mcp', 'https://rebind.example.test/mcp', 'tools/call', { name: 'ping' }),
    ).rejects.toThrow(/SSRF blocked/i);

    const metaHarness = createMcpHarness({
      db,
      lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
    });
    await expect(
      metaHarness.transport.jsonRpc('tenant-rebind-mcp', 'https://rebind.example.test/mcp', 'tools/call', { name: 'ping' }),
    ).rejects.toThrow(/SSRF blocked/i);
    expect(unpinnedSpy).not.toHaveBeenCalled();

    // 3. Global MCP against real local HTTP server: TOCTOU DNS rebind cannot redirect socket away from pinned 127.0.0.1, and 302 is rejected
    let redirectTargetHit = false;
    const srv = http.createServer(async (req, res) => {
      if (req.url === '/redir') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      if (req.url === '/latest/meta-data/') {
        redirectTargetHit = true;
        res.writeHead(200);
        res.end('leaked');
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: string; method: string };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { ok: true, method: rpc.method } }));
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));

    let localDnsCalls = 0;
    const localHarness = createMcpHarness({
      db,
      lookupFn: async () => {
        localDnsCalls += 1;
        return localDnsCalls <= 2
          ? [{ address: '127.0.0.1', family: 4 }]
          : [{ address: '169.254.169.254', family: 4 }];
      },
    });
    localHarness.connectors.installConnector({
      id: 'global-pinned-mcp',
      name: 'Global Pinned MCP',
      kind: 'mcp-http',
      url: `http://rebind.example.test:${port}/mcp`,
    });
    const localOk = await localHarness.transport.jsonRpc(
      'global-pinned-mcp',
      `http://rebind.example.test:${port}/mcp`,
      'tools/call',
      {},
    );
    expect(localOk).toEqual({ ok: true, method: 'tools/call' });
    expect(unpinnedSpy).not.toHaveBeenCalled();

    const redirectHarness = createMcpHarness({
      db,
      lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    await expect(
      redirectHarness.transport.jsonRpc(
        'global-pinned-mcp',
        `http://rebind.example.test:${port}/redir`,
        'initialize',
        {},
      ),
    ).rejects.toThrow(/unexpected redirect/i);
    expect(redirectTargetHit).toBe(false);

    // 4. Custom fetchImpl returning 302 directly (ignoring redirect: 'error') is still rejected
    const silent302Harness = createMcpHarness({
      db,
      fetchImpl: (async () =>
        new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/' } })) as FetchLike,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    await expect(
      silent302Harness.transport.jsonRpc('tenant-rebind-mcp', 'https://rebind.example.test/mcp', 'initialize', {}),
    ).rejects.toThrow(/unexpected redirect/i);
  });

  it('McpTransport openLegacySseSession validates and pins the server-emitted endpoint postUrl and blocks DNS rebinding', async () => {
    const { db, memberId } = makeTempDb();
    const unpinnedSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected unpinned fetch'));

    // 1. Real legacy SSE server: verify endpoint postUrl is pinned via createPinnedFetch across initial and subsequent calls
    let sseStreamRes: http.ServerResponse | null = null;
    const postedUrls: string[] = [];
    const legacySrv = http.createServer(async (req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname === '/sse' && req.method === 'POST') {
        res.writeHead(405, { 'Content-Type': 'text/plain' });
        res.end('Method Not Allowed');
        return;
      }
      if (u.pathname === '/sse' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write('event: endpoint\ndata: /messages?sid=pin1\n\n');
        sseStreamRes = res;
        req.on('close', () => {
          sseStreamRes = null;
        });
        return;
      }
      if (u.pathname === '/messages' && req.method === 'POST') {
        postedUrls.push(u.pathname + u.search);
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: string; method: string };
        res.writeHead(202);
        res.end();
        const result = rpc.method === 'initialize' ? { protocolVersion: '2024-11-05' } : { ok: true, method: rpc.method };
        sseStreamRes?.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result })}\n\n`);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => legacySrv.listen(0, '127.0.0.1', resolve));
    const port = (legacySrv.address() as { port: number }).port;
    cleanups.push(() => {
      sseStreamRes?.end();
      legacySrv.closeAllConnections?.();
      return new Promise<void>((resolve) => legacySrv.close(() => resolve()));
    });

    // Global connector: allowLocalhost=true for initial sseUrl + endpoint event, then if postUrl ever re-resolved it would get 169.254.169.254
    let pinnedStep = 0;
    const pinnedSseHarness = createMcpHarness({
      db,
      lookupFn: async () => {
        pinnedStep += 1;
        // Call 1: initialize outer check (sseUrl)
        // Call 2: endpoint event validation (postUrl)
        // Call 3: subsequent jsonRpc call check (sseUrl) - still safe, while POST to postUrl uses pinned postAddresses
        return [{ address: '127.0.0.1', family: 4 }];
      },
    });
    pinnedSseHarness.connectors.installConnector({
      id: 'global-legacy-sse',
      name: 'Global Legacy SSE',
      kind: 'mcp-sse',
      url: `http://sse-rebind.example.test:${port}/sse`,
    });

    const first = await pinnedSseHarness.transport.jsonRpc(
      'global-legacy-sse',
      `http://sse-rebind.example.test:${port}/sse`,
      'tools/call',
      {},
    );
    expect(first).toEqual({ ok: true, method: 'tools/call' });
    expect(postedUrls).toEqual(['/messages?sid=pin1', '/messages?sid=pin1']);
    expect(unpinnedSpy).not.toHaveBeenCalled();

    // 2. If DNS rebinds to 169.254.169.254 BEFORE the endpoint event URL is validated, openLegacySseSession must reject it and never POST to /messages
    const postedBeforeRebind = postedUrls.length;
    sseStreamRes?.end();
    pinnedSseHarness.transport.clearSessions('global-legacy-sse');

    let rebindStep = 0;
    const rebindSseHarness = createMcpHarness({
      db,
      lookupFn: async () => {
        rebindStep += 1;
        // Call 1: outer tools/call endpoint check (127.0.0.1)
        // Call 2: inner initialize endpoint check (127.0.0.1)
        // Call 3: endpoint event postUrl validation -> rebound to cloud metadata 169.254.169.254!
        if (rebindStep <= 2) return [{ address: '127.0.0.1', family: 4 }];
        return [{ address: '169.254.169.254', family: 4 }];
      },
    });
    await expect(
      rebindSseHarness.transport.jsonRpc(
        'global-legacy-sse',
        `http://sse-rebind.example.test:${port}/sse`,
        'tools/call',
        {},
      ),
    ).rejects.toThrow(/SSRF blocked/i);
    expect(postedUrls).toHaveLength(postedBeforeRebind);
    expect(unpinnedSpy).not.toHaveBeenCalled();

    // 3. Tenant legacy SSE (allowLocalhost=false): public IP -> 127.0.0.1 on endpoint event is blocked and pinned on public IP
    const tenantSseConnectors = new ConnectorsManager(db, {});
    tenantSseConnectors.installConnector({
      id: 'tenant-legacy-sse',
      name: 'Tenant Legacy SSE',
      kind: 'mcp-sse',
      url: 'https://sse-tenant.example.test/sse',
      ownerUserId: memberId,
    });
    let tenantStep = 0;
    const tenantLookups = mockHttpsRequestPinnedCapture((url, _opts, _body) => {
      if (url.pathname === '/sse' && !_body) {
        return {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          body: 'event: endpoint\ndata: /messages?sid=t1\n\n',
        };
      }
      if (url.pathname === '/sse') {
        return { status: 405, body: 'Method Not Allowed' };
      }
      return { status: 202, body: '' };
    });
    const tenantStdio = new StdioMcpPool({});
    cleanups.push(() => tenantStdio.shutdownAll());
    const tenantAccounts = new ConnectorAccounts(
      db,
      (id) => tenantSseConnectors.getConnector(id),
      () => {},
    );
    const tenantTransport = new McpTransport({
      db,
      fetchImpl: globalThis.fetch as unknown as FetchLike,
      lookupFn: async () => {
        tenantStep += 1;
        // Initial SSE check returns public IP; endpoint event rebinds to 127.0.0.1!
        if (tenantStep === 1) return [{ address: '93.184.216.34', family: 4 }];
        return [{ address: '127.0.0.1', family: 4 }];
      },
      stdioPool: tenantStdio,
      accounts: tenantAccounts,
      emitConnectorsChanged: () => {},
    });

    await expect(
      tenantTransport.jsonRpc('tenant-legacy-sse', 'https://sse-tenant.example.test/sse', 'initialize', {}),
    ).rejects.toThrow(/SSRF blocked.*127\.0\.0\.1/i);
    // POST to /sse (405) + GET to /sse both pinned to 93.184.216.34; /messages was never called
    expect(tenantLookups.map((l) => l.url)).toEqual([
      'https://sse-tenant.example.test/sse',
      'https://sse-tenant.example.test/sse',
    ]);
    expect(tenantLookups.every((l) => l.pinnedAddresses[0]?.address === '93.184.216.34')).toBe(true);
  });

  it('OAuthPkceManager pins DNS via createPinnedFetch across discovery, DCR, token exchange, and refresh, and blocks rebinding to 127.0.0.1/169.254.169.254', async () => {
    const { db, adminId } = makeTempDb();
    const unpinnedSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected unpinned fetch'));
    const connectors = new ConnectorsManager(db);
    connectors.installConnector({ id: 'mcp-oauth-test', name: 'MCP OAuth Test', kind: 'oauth' });

    const captured = mockHttpsRequestPinnedCapture((url, _opts, rawBody) => {
      if (url.pathname === '/mcp') {
        return {
          status: 401,
          headers: {
            'www-authenticate': 'Bearer resource_metadata="https://oauth.example.test/.well-known/oauth-protected-resource/mcp"',
          },
          body: 'Unauthorized',
        };
      }
      if (url.pathname === '/.well-known/oauth-protected-resource/mcp') {
        return {
          status: 200,
          body: JSON.stringify({
            resource: 'https://oauth.example.test/mcp',
            authorization_servers: ['https://oauth.example.test'],
            scopes_supported: ['read'],
          }),
        };
      }
      if (url.pathname === '/.well-known/oauth-authorization-server') {
        return {
          status: 200,
          body: JSON.stringify({
            issuer: 'https://oauth.example.test',
            authorization_endpoint: 'https://oauth.example.test/authorize',
            token_endpoint: 'https://oauth.example.test/token',
            registration_endpoint: 'https://oauth.example.test/register',
            token_endpoint_auth_methods_supported: ['client_secret_post'],
          }),
        };
      }
      if (url.pathname === '/register') {
        return {
          status: 200,
          body: JSON.stringify({
            client_id: 'dcr-client-1',
            client_secret: 'dcr-secret-1',
            token_endpoint_auth_method: 'client_secret_post',
          }),
        };
      }
      if (url.pathname === '/token') {
        if (rawBody.includes('grant_type=refresh_token')) {
          return {
            status: 200,
            body: JSON.stringify({ access_token: 'tok-refreshed-2', refresh_token: 'ref-2', expires_in: 3600 }),
          };
        }
        return {
          status: 200,
          body: JSON.stringify({ access_token: 'tok-initial-1', refresh_token: 'ref-1', expires_in: 3600 }),
        };
      }
      return { status: 404, body: '' };
    });

    // 1. Happy path: all 6 OAuth HTTP calls (probe, resource meta, AS meta, DCR, token exchange, token refresh) pin 93.184.216.34
    const oauthPinned = new OAuthPkceManager(
      db,
      connectors,
      globalThis.fetch as unknown as FetchLike,
      async () => [{ address: '93.184.216.34', family: 4 }],
    );

    const disc = await oauthPinned.discoverAndRegisterMcpOAuth({
      connectorId: 'mcp-oauth-test',
      endpointUrl: 'https://oauth.example.test/mcp',
      redirectUri: 'https://app.example.test/oauth/callback',
    });
    expect(disc.ok).toBe(true);
    expect(disc.clientId).toBe('dcr-client-1');

    const started = oauthPinned.startAuthorization({
      userId: adminId,
      connectorId: 'mcp-oauth-test',
      authorizeUrl: disc.authorizeUrl!,
      tokenUrl: disc.tokenUrl!,
      clientId: disc.clientId!,
      clientSecret: disc.clientSecret,
      redirectUri: 'https://app.example.test/oauth/callback',
      scopes: ['read'],
    });
    const cb = await oauthPinned.completeCallback({ state: started.state, code: 'code-123' });
    expect(cb.ok).toBe(true);

    const refreshed = await oauthPinned.refreshAccountToken({
      userId: adminId,
      connectorId: 'mcp-oauth-test',
      accountId: cb.accountId,
    });
    expect(refreshed.ok).toBe(true);
    expect(unpinnedSpy).not.toHaveBeenCalled();
    expect(captured.length).toBe(6);
    expect(captured.every((c) => c.pinnedAddresses[0]?.address === '93.184.216.34')).toBe(true);

    // 2. DNS rebinding to 127.0.0.1 / 169.254.169.254 is blocked across discovery, DCR, token exchange, and refresh before any request
    const callsBeforeBlocked = captured.length;
    for (const blockedIp of ['127.0.0.1', '169.254.169.254']) {
      const oauthBlocked = new OAuthPkceManager(
        db,
        connectors,
        globalThis.fetch as unknown as FetchLike,
        async () => [{ address: blockedIp, family: 4 }],
      );

      const blockedDisc = await oauthBlocked.discoverAndRegisterMcpOAuth({
        connectorId: 'mcp-oauth-test',
        endpointUrl: 'https://oauth.example.test/mcp',
        redirectUri: 'https://app.example.test/oauth/callback',
      });
      expect(blockedDisc.ok).toBe(false);
      expect(blockedDisc.reason).toMatch(/SSRF blocked/i);

      const st = oauthBlocked.startAuthorization({
        userId: adminId,
        connectorId: 'mcp-oauth-test',
        authorizeUrl: 'https://oauth.example.test/authorize',
        tokenUrl: 'https://oauth.example.test/token',
        clientId: 'cid',
        redirectUri: 'https://app.example.test/oauth/callback',
      });
      await expect(oauthBlocked.completeCallback({ state: st.state, code: 'code-rebind' })).rejects.toThrow(
        /tokenUrl blocked.*SSRF blocked/i,
      );

      await expect(
        oauthBlocked.refreshAccountToken({
          userId: adminId,
          connectorId: 'mcp-oauth-test',
          accountId: cb.accountId,
        }),
      ).rejects.toThrow(/tokenUrl blocked.*SSRF blocked/i);
    }

    // Also test DNS rebinding right at DCR registration_endpoint after metadata discovery succeeded
    let dcrLookupCount = 0;
    const oauthDcrRebind = new OAuthPkceManager(
      db,
      connectors,
      globalThis.fetch as unknown as FetchLike,
      async () => {
        dcrLookupCount += 1;
        // Probe (1) + resource meta (2) + AS meta (3) succeed with public IP; DCR registration_endpoint (4) rebinds to 169.254.169.254
        return dcrLookupCount <= 3
          ? [{ address: '93.184.216.34', family: 4 }]
          : [{ address: '169.254.169.254', family: 4 }];
      },
    );
    const dcrBlocked = await oauthDcrRebind.discoverAndRegisterMcpOAuth({
      connectorId: 'mcp-oauth-dcr-rebind',
      endpointUrl: 'https://oauth.example.test/mcp',
      redirectUri: 'https://app.example.test/oauth/callback',
    });
    expect(dcrBlocked.ok).toBe(false);
    expect(dcrBlocked.reason).toMatch(/SSRF blocked.*169\.254\.169\.254/i);
    // Only probe + resource meta + AS meta ran; /register was never sent
    expect(captured.slice(callsBeforeBlocked).map((c) => new URL(c.url).pathname)).toEqual([
      '/mcp',
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-authorization-server',
    ]);
    expect(unpinnedSpy).not.toHaveBeenCalled();

    // 3. Custom mock fetchImpl returning 302 directly is rejected on token exchange and refresh
    const silent302OAuth = new OAuthPkceManager(
      db,
      connectors,
      (async () => new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/' } })) as FetchLike,
      async () => [{ address: '93.184.216.34', family: 4 }],
    );
    const st302 = silent302OAuth.startAuthorization({
      userId: adminId,
      connectorId: 'mcp-oauth-test',
      authorizeUrl: 'https://oauth.example.test/authorize',
      tokenUrl: 'https://oauth.example.test/token',
      clientId: 'cid',
      redirectUri: 'https://app.example.test/oauth/callback',
    });
    await expect(silent302OAuth.completeCallback({ state: st302.state, code: 'c' })).rejects.toThrow(
      /unexpected redirect/i,
    );
    await expect(
      silent302OAuth.refreshAccountToken({
        userId: adminId,
        connectorId: 'mcp-oauth-test',
        accountId: cb.accountId,
      }),
    ).rejects.toThrow(/unexpected redirect/i);
  });
});
