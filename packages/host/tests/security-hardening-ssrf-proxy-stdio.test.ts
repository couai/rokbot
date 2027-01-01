import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StdioMcpPool } from '../src/connectors/stdio-pool.js';
import { clearRegistryCache, fetchAndVerifyRemoteBundle, fetchRemoteRegistryItems } from '../src/plugins/hot-plug.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { handleFederationLocalRoutes, type FederationPeer } from '../src/server/federation.js';
import { UpdateTransport } from '../src/server/updates/download.js';
import type { HostUpdatesConfig, PlatformManifestCacheEntry, UpdatePlatformKey } from '../src/server/updates/types.js';
import { HostDatabase } from '../src/storage/db.js';
import type { AuthContext } from '../src/auth/service.js';
import type { DnsLookupFn } from '../src/util/ssrf.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  clearRegistryCache();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(async () => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

describe('Security hardening regressions (SSRF, proxy, federation, hot-plug, stdio-pool)', () => {
  it('blocks SSRF targets, extraEndpoints.decision SSRF, and 3xx redirects on models-core endpoints', async () => {
    const fetchCalls: Array<{ url: string; redirect?: RequestRedirect }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push({ url, redirect: init?.redirect });
      if (url.startsWith('https://redirect-evil.example.com')) {
        return new Response('', {
          status: 302,
          headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const dir = makeTempDir('rokbot-sec-models-');
    const server: HostServer = createHostServer({
      dataDir: dir,
      port: 0,
      forceDemoLlm: true,
      fetchImpl: mockFetch,
    });
    cleanups.push(() => server.stop());
    await server.start(false);

    const setupRes = await fetch(`${server.url}/admin/api/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'password-1234', displayName: 'Admin' }),
    });
    const cookie = (setupRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    const hdrs = { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: cookie };

    // 1. detect-protocol blocks metadata/restricted SSRF targets without calling fetch
    for (const badBase of [
      'http://169.254.169.254/latest',
      'http://metadata.google.internal/v1',
      'http://[::ffff:169.254.169.254]/latest',
    ]) {
      const res = await fetch(`${server.url}/admin/api/model/providers/detect-protocol`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ baseUrl: badBase }),
      });
      expect(res.status).toBe(403);
    }
    const badSchemeRes = await fetch(`${server.url}/admin/api/model/providers/detect-protocol`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ baseUrl: 'file:///etc/passwd' }),
    });
    expect(badSchemeRes.status).toBe(400);
    expect(fetchCalls).toHaveLength(0);

    // 2. test-models blocks metadata baseUrl and private/loopback extraEndpoints.decision
    const badTestBase = await fetch(`${server.url}/admin/api/model/providers/test-models`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ baseUrl: 'http://169.254.169.254/latest/v1', models: ['gpt-4o'] }),
    });
    expect(badTestBase.status).toBe(403);

    const badLoopbackDecision = await fetch(`${server.url}/admin/api/model/providers/test-models`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        baseUrl: 'https://relay.example.com/v1',
        models: ['rerank-v3.5'],
        extraEndpoints: { decision: 'http://127.0.0.1:11434/v1' },
      }),
    });
    expect(badLoopbackDecision.status).toBe(403);

    const badExtraEp = await fetch(`${server.url}/admin/api/model/providers/test-models`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        baseUrl: 'https://relay.example.com/v1',
        models: ['rerank-v3.5'],
        extraEndpoints: { decision: 'http://169.254.169.254/latest/meta-data/' },
      }),
    });
    expect(badExtraEp.status).toBe(403);
    expect(fetchCalls).toHaveLength(0);

    // 3. detect-protocol & test-models enforce redirect: 'error' and reject 302s
    const redirDet = await fetch(`${server.url}/admin/api/model/providers/detect-protocol`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ baseUrl: 'https://redirect-evil.example.com/v1' }),
    });
    expect(redirDet.status).toBe(200);
    const redirDetJson = (await redirDet.json()) as { ok: boolean; results: Array<{ ok: boolean; error?: string }> };
    expect(redirDetJson.ok).toBe(false);
    expect(redirDetJson.results.every((r) => !r.ok && /redirect/i.test(r.error ?? ''))).toBe(true);
    expect(fetchCalls.every((c) => c.redirect === 'error')).toBe(true);

    // 4. fetch-icon enforces redirect: 'error' and blocks 302 -> 169.254.169.254
    fetchCalls.length = 0;
    const redirIcon = await fetch(`${server.url}/admin/api/model/providers/fetch-icon`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ baseUrl: 'https://redirect-evil.example.com' }),
    });
    expect(redirIcon.status).toBe(200);
    const redirIconJson = (await redirIcon.json()) as { ok: boolean };
    expect(redirIconJson.ok).toBe(false);
    expect(fetchCalls.every((c) => c.redirect === 'error')).toBe(true);

    const metaIcon = await fetch(`${server.url}/admin/api/model/providers/fetch-icon`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ baseUrl: 'http://metadata.google.internal' }),
    });
    expect(metaIcon.status).toBe(200);
    expect(((await metaIcon.json()) as { ok: boolean }).ok).toBe(false);
  });

  it('blocks DNS rebinding and 3xx redirects in hot-plug registry & bundle fetchers', async () => {
    const fetchSpy = vi.fn(async (_input: string | URL, _init?: RequestInit) => {
      return new Response('', { status: 302, headers: { Location: 'http://127.0.0.1/evil.json' } });
    });
    const rebindLookup: DnsLookupFn = async () => [{ address: '169.254.169.254' }];
    const publicLookup: DnsLookupFn = async () => [{ address: '93.184.216.34' }];

    // Registry DNS rebinding blocked before fetch is invoked
    const regRebind = await fetchRemoteRegistryItems(
      [{ url: 'https://rebind.example.com/registry.json' }],
      { fetchImpl: fetchSpy as unknown as typeof fetch, lookupFn: rebindLookup },
    );
    expect(regRebind.items).toHaveLength(0);
    expect(regRebind.errors[0]?.error).toMatch(/SSRF blocked/i);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Bundle DNS rebinding blocked before fetch is invoked
    await expect(
      fetchAndVerifyRemoteBundle({
        bundleUrl: 'https://rebind.example.com/bundle.json',
        fetchImpl: fetchSpy as unknown as typeof fetch,
        lookupFn: rebindLookup,
      }),
    ).rejects.toThrow(/SSRF blocked/i);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Redirect 302 blocked with redirect: 'error'
    const regRedir = await fetchRemoteRegistryItems(
      [{ url: 'https://redir.example.com/registry.json' }],
      { fetchImpl: fetchSpy as unknown as typeof fetch, lookupFn: publicLookup },
    );
    expect(regRedir.items).toHaveLength(0);
    expect(regRedir.errors[0]?.error).toMatch(/redirect/i);
    expect(fetchSpy.mock.calls[0]?.[1]?.redirect).toBe('error');

    await expect(
      fetchAndVerifyRemoteBundle({
        bundleUrl: 'https://redir.example.com/bundle.json',
        fetchImpl: fetchSpy as unknown as typeof fetch,
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow(/redirect/i);
  });

  it('enforces DNS rebinding & redirect protections on federation registration and ping', async () => {
    const dir = makeTempDir('rokbot-sec-fed-');
    const db = new HostDatabase(dir);
    cleanups.push(async () => db.close());

    const adminAuth = { user: { id: 'u1', role: 'admin', username: 'admin' } } as unknown as AuthContext;
    let resolvedIp = '93.184.216.34';
    const lookupFn: DnsLookupFn = async () => [{ address: resolvedIp }];
    const fetchSpy = vi.fn(async () => {
      return new Response('', { status: 302, headers: { Location: 'http://127.0.0.1/secret' } });
    });

    const runRoute = async (method: string, pathname: string, bodyObj?: unknown) => {
      const req = {
        method,
        headers: { 'content-type': 'application/json' },
        [Symbol.asyncIterator]: async function* () {
          if (bodyObj !== undefined) yield Buffer.from(JSON.stringify(bodyObj));
        },
      } as unknown as http.IncomingMessage;
      let statusCode = 200;
      let responseBody = '';
      const res = {
        writeHead(code: number) {
          statusCode = code;
          return res;
        },
        end(chunk?: string | Buffer) {
          responseBody = chunk ? String(chunk) : '';
        },
      } as unknown as http.ServerResponse;
      await handleFederationLocalRoutes(
        req,
        res,
        new URL(`http://127.0.0.1${pathname}`),
        adminAuth,
        db,
        fetchSpy as unknown as typeof fetch,
        lookupFn,
      );
      return { statusCode, json: responseBody ? JSON.parse(responseBody) : null };
    };

    // Registration rejects DNS rebinding to metadata IP
    resolvedIp = '169.254.169.254';
    await expect(
      runRoute('POST', '/local/federation/peers', { name: 'Evil', baseUrl: 'https://rebind.example.com' }),
    ).rejects.toThrow(/SSRF blocked/i);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Registration succeeds when DNS resolves to public IP
    resolvedIp = '93.184.216.34';
    const created = await runRoute('POST', '/local/federation/peers', {
      name: 'PeerA',
      baseUrl: 'https://peer-a.example.com',
    });
    expect(created.statusCode).toBe(201);
    const peerId = (created.json as { peer: FederationPeer }).peer.id;

    // If DNS later rebinds before ping, HMAC request is NOT dispatched
    resolvedIp = '127.0.0.1';
    await expect(runRoute('POST', `/local/federation/ping/${peerId}`)).rejects.toThrow(/SSRF blocked/i);
    expect(fetchSpy).not.toHaveBeenCalled();

    // If DNS stays public, redirect: 'error' is passed and 302 is blocked
    resolvedIp = '93.184.216.34';
    await expect(runRoute('POST', `/local/federation/ping/${peerId}`)).rejects.toThrow(/redirect/i);
    expect((fetchSpy.mock.calls[0] as unknown[] | undefined)?.[1]).toMatchObject({ redirect: 'error' });
  });

  it('restricts /local/updates/fetch to admin and rejects arbitrary GitHub or substring-matched manifest URLs', async () => {
    const dir = makeTempDir('rokbot-sec-updates-');
    const server = createHostServer({
      dataDir: dir,
      port: 0,
      host: '127.0.0.1',
      forceDemoLlm: true,
      allowPrivateUpdateUpstream: false,
    });
    cleanups.push(() => server.stop());
    await server.start(false);

    const admin = server.auth.createUser({ username: 'admin', displayName: 'Admin', password: 'password123', role: 'admin' });
    const member = server.auth.createUser({ username: 'member', displayName: 'Member', password: 'password123', role: 'member' });
    const memberLogin = server.auth.login(
      { deviceName: 'M', platform: 'desktop', username: member.username, password: 'password123' },
      server.url,
      '127.0.0.1',
    );
    void admin;

    // Non-admin member cannot use /local/updates/fetch at all
    const memberProxy = await fetch(
      `${server.url}/local/updates/fetch?url=${encodeURIComponent('https://updates.rokbot.cosfoc.com/app.apk')}`,
      { headers: { Authorization: `Bearer ${memberLogin.token}` } },
    );
    expect(memberProxy.status).toBe(403);

    // UpdateTransport.proxyDownload rejects arbitrary GitHub URLs and releaseNotes substring matches
    const cfg: HostUpdatesConfig = {
      enabled: true,
      upstreamBaseUrl: 'https://updates.rokbot.cosfoc.com',
      platformUrls: {},
      track: 'stable',
      autoCheckEnabled: true,
      autoCheckIntervalMinutes: 60,
      autoPushEnabled: false,
      allowProxyDownload: true,
    };
    const transport = new UpdateTransport(() => cfg, {
      allowPrivateUpstream: false,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    const cache = new Map<UpdatePlatformKey, PlatformManifestCacheEntry>([
      [
        'android',
        {
          platform: 'android',
          upstreamUrl: 'https://updates.rokbot.cosfoc.com/android.json',
          fetchedAt: new Date().toISOString(),
          fetchedAtMs: Date.now(),
          downloadUrl: 'https://cdn.rokbot.example.com/rokbot-0.2.0.apk',
          manifest: {
            versionName: '0.2.0',
            url: 'https://cdn.rokbot.example.com/rokbot-0.2.0.apk',
            releaseNotes: 'Do not fetch https://evil.example.com/trojan.apk from notes',
            deltas: [{ url: 'https://cdn.rokbot.example.com/delta.rbdelta' }],
          },
        } as PlatformManifestCacheEntry,
      ],
    ]);

    const fakeReq = { method: 'HEAD', headers: {} } as unknown as http.IncomingMessage;
    const fakeRes = {} as unknown as http.ServerResponse;

    await expect(
      transport.proxyDownload(fakeReq, fakeRes, 'https://github.com/attacker/repo/raw/main/payload.bin', cache),
    ).rejects.toThrow(/origin is not allowed/i);

    await expect(
      transport.proxyDownload(fakeReq, fakeRes, 'https://objects.githubusercontent.com/attacker/blob', cache),
    ).rejects.toThrow(/origin is not allowed/i);

    await expect(
      transport.proxyDownload(fakeReq, fakeRes, 'https://evil.example.com/trojan.apk', cache),
    ).rejects.toThrow(/origin is not allowed/i);

    // Substring prefix of an allowed manifest URL must NOT pass
    await expect(
      transport.proxyDownload(fakeReq, fakeRes, 'https://cdn.rokbot.example.com/rokbot-0.2', cache),
    ).rejects.toThrow(/origin is not allowed/i);
  });

  it('enforces MCP stdio restart limit, exponential backoff, config reset, and post-cooldown recovery', async () => {
    const pool = new StdioMcpPool({
      maxRestarts: 5,
      backoffBaseMs: 25,
      maxRestartBackoffMs: 5_000,
    });
    cleanups.push(async () => pool.shutdownAll());

    const failingCfg = { command: process.execPath, args: ['-e', 'process.exit(1)'] };
    const t0 = Date.now();
    for (let i = 0; i < 5; i++) {
      await expect(pool.request('fail-conn', failingCfg, 'tools/list', {})).rejects.toThrow(/terminated/i);
    }
    const elapsedMs = Date.now() - t0;
    // Exponential backoff across restarts 1..4: 25 + 50 + 100 + 200 = 375ms
    expect(elapsedMs).toBeGreaterThanOrEqual(300);

    // 6th attempt must immediately fail with restart limit backoff without respawning
    const tLimit = Date.now();
    await expect(pool.request('fail-conn', failingCfg, 'tools/list', {})).rejects.toThrow(
      /exceeded restart limit; backing off/i,
    );
    expect(Date.now() - tLimit).toBeLessThan(100);

    // Changing config resets tracker and allows immediate execution with a healthy stdio server
    const healthyScript = `
      const rl = require('readline').createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.id !== undefined) {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true, method: msg.method } }) + '\\n');
        }
      });
    `;
    const healthyCfg = { command: process.execPath, args: ['-e', healthyScript] };
    const res = (await pool.request('fail-conn', healthyCfg, 'tools/list', {})) as { ok: boolean; method: string };
    expect(res).toEqual({ ok: true, method: 'tools/list' });

    // Also verify post-cooldown recovery resets restart counter on a fresh pool
    const cooldownPool = new StdioMcpPool({
      maxRestarts: 2,
      backoffBaseMs: 10,
      maxRestartBackoffMs: 120,
    });
    cleanups.push(async () => cooldownPool.shutdownAll());
    await expect(cooldownPool.request('recover-conn', failingCfg, 'tools/list', {})).rejects.toThrow(/terminated/i);
    await expect(cooldownPool.request('recover-conn', failingCfg, 'tools/list', {})).rejects.toThrow(/terminated/i);
    await expect(cooldownPool.request('recover-conn', failingCfg, 'tools/list', {})).rejects.toThrow(
      /exceeded restart limit/i,
    );
    await new Promise((r) => setTimeout(r, 140));
    // First attempt after cooldown still uses same connectorId (via close-less recovery or new healthy process? wait: same config would exit again;
    // simulate a transient crash script that fails twice then succeeds on 3rd spawn!)
    const markerFile = path.join(makeTempDir('rokbot-stdio-marker-'), 'count.txt');
    const transientScript = `
      const fs = require('fs');
      const f = ${JSON.stringify(markerFile)};
      const n = (fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0) + 1;
      fs.writeFileSync(f, String(n));
      if (n <= 2) process.exit(1);
      const rl = require('readline').createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.id !== undefined) {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { attempt: n } }) + '\\n');
        }
      });
    `;
    const transientCfg = { command: process.execPath, args: ['-e', transientScript] };
    await expect(cooldownPool.request('transient-conn', transientCfg, 'tools/list', {})).rejects.toThrow(/terminated/i);
    await expect(cooldownPool.request('transient-conn', transientCfg, 'tools/list', {})).rejects.toThrow(/terminated/i);
    await expect(cooldownPool.request('transient-conn', transientCfg, 'tools/list', {})).rejects.toThrow(
      /exceeded restart limit/i,
    );
    await new Promise((r) => setTimeout(r, 140));
    const recovered = (await cooldownPool.request('transient-conn', transientCfg, 'tools/list', {})) as {
      attempt: number;
    };
    expect(recovered.attempt).toBe(3);
  });
});
