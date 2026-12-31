import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearRegistryCache,
  fetchRemoteRegistryItems,
  getRegistryCacheSize,
  MAX_REGISTRY_CACHE_ENTRIES,
  REGISTRY_CACHE_TTL_MS,
} from '../src/plugins/hot-plug.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import {
  getPasswordFailureRecord,
  MAX_PASSWORD_FAILURE_TRACKER_ENTRIES,
  passwordFailureTracker,
  recordPasswordFailure,
  sweepExpiredPasswordFailures,
} from '../src/server/routes/local/helpers.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  clearRegistryCache();
  passwordFailureTracker.clear();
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

describe('P2 fixes: admin provider credits SSRF/hostname & bounded caches', () => {
  it('enforces SSRF, redirect, and strict openrouter.ai hostname checks on /admin/api/model/providers/:id/credits', async () => {
    const fetchCalls: Array<{
      url: string;
      redirect?: RequestRedirect;
      headers: Record<string, string>;
    }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers: Record<string, string> = {};
      if (init?.headers) {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          headers[k.toLowerCase()] = v;
        }
      }
      fetchCalls.push({ url, redirect: init?.redirect, headers });

      if (url.startsWith('https://redirect-evil.example.com')) {
        return new Response('', {
          status: 302,
          headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
        });
      }
      return new Response(JSON.stringify({ data: { total_credits: 12, total_usage: 2 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const dir = makeTempDir('rokbot-p2-credits-');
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

    const getRes = await fetch(`${server.url}/admin/api/model`, { headers: { Cookie: cookie } });
    const getJson = (await getRes.json()) as {
      config: { version: number; providers: Array<Record<string, unknown>>; profiles: Array<Record<string, unknown>>; defaultRoute: Record<string, unknown> };
    };
    const cfg = getJson.config;

    const addProv = (id: string, baseUrl: string) => {
      cfg.providers.push({
        id,
        name: id,
        apiFormat: 'openai',
        baseUrl,
        apiKey: 'sk-test-1234567890',
        fetchModelsList: false,
        streamEnabled: true,
        errorHandling: 'host',
      });
    };

    addProv('ssrf-loopback', 'http://127.0.0.1:8080/v1');
    addProv('ssrf-metadata', 'http://169.254.169.254/latest');
    addProv('ssrf-internal', 'http://metadata.google.internal/v1');
    addProv('cred-url', 'https://user:pass@openrouter.ai/api/v1');
    addProv('redir-evil', 'https://redirect-evil.example.com/v1');
    addProv('or-root', 'https://openrouter.ai/api/v1');
    addProv('or-sub', 'https://api.openrouter.ai/api/v1');
    addProv('spoof-path', 'https://evil.example.com/openrouter.ai/v1');
    addProv('spoof-query', 'https://evil.example.com/v1?next=openrouter.ai');
    addProv('spoof-suffix', 'https://evil-openrouter.ai/v1');
    addProv('spoof-prefix', 'https://openrouter.ai.evil.com/v1');

    const putRes = await fetch(`${server.url}/admin/api/model`, {
      method: 'PUT',
      headers: hdrs,
      body: JSON.stringify(cfg),
    });
    expect(putRes.status).toBe(200);

    // 1. Private / metadata / internal hosts are blocked with 403 and never invoke fetch
    for (const id of ['ssrf-loopback', 'ssrf-metadata', 'ssrf-internal']) {
      const res = await fetch(`${server.url}/admin/api/model/providers/${id}/credits`, {
        method: 'POST',
        headers: hdrs,
        body: '{}',
      });
      expect(res.status).toBe(403);
    }

    // 2. Credentialed URL rejected with 400 and never invokes fetch
    const credUrlRes = await fetch(`${server.url}/admin/api/model/providers/cred-url/credits`, {
      method: 'POST',
      headers: hdrs,
      body: '{}',
    });
    expect(credUrlRes.status).toBe(400);
    expect(fetchCalls).toHaveLength(0);

    // 3. 3xx redirects are blocked via wrapNoRedirectFetch (redirect: 'error')
    const redirRes = await fetch(`${server.url}/admin/api/model/providers/redir-evil/credits`, {
      method: 'POST',
      headers: hdrs,
      body: '{}',
    });
    expect(redirRes.status).toBe(200);
    const redirJson = (await redirRes.json()) as { ok: boolean; error?: string };
    expect(redirJson.ok).toBe(false);
    expect(redirJson.error).toMatch(/redirect/i);
    expect(fetchCalls.at(-1)?.redirect).toBe('error');

    // 4. Legitimate openrouter.ai and *.openrouter.ai receive /api/v1/credits + OpenRouter headers
    fetchCalls.length = 0;
    for (const [id, expectedUrl] of [
      ['or-root', 'https://openrouter.ai/api/v1/credits'],
      ['or-sub', 'https://api.openrouter.ai/api/v1/credits'],
    ] as const) {
      const res = await fetch(`${server.url}/admin/api/model/providers/${id}/credits`, {
        method: 'POST',
        headers: hdrs,
        body: '{}',
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; remainingCredits: number };
      expect(json.ok).toBe(true);
      expect(json.remainingCredits).toBe(10);
      const call = fetchCalls.at(-1)!;
      expect(call.url).toBe(expectedUrl);
      expect(call.redirect).toBe('error');
      expect(call.headers['http-referer']).toBe('https://rokbot.dev');
      expect(call.headers['x-title']).toBe('RokBot');
    }

    // 5. Lookalike hostnames or URLs containing openrouter.ai in path/query never get OpenRouter headers or /api/v1/credits
    fetchCalls.length = 0;
    for (const [id, expectedUrl] of [
      ['spoof-path', 'https://evil.example.com/openrouter.ai/v1/credits'],
      ['spoof-query', 'https://evil.example.com/v1?next=openrouter.ai/credits'],
      ['spoof-suffix', 'https://evil-openrouter.ai/v1/credits'],
      ['spoof-prefix', 'https://openrouter.ai.evil.com/v1/credits'],
    ] as const) {
      const res = await fetch(`${server.url}/admin/api/model/providers/${id}/credits`, {
        method: 'POST',
        headers: hdrs,
        body: '{}',
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean };
      expect(json.ok).toBe(true);
      const call = fetchCalls.at(-1)!;
      expect(call.url).toBe(expectedUrl);
      expect(call.redirect).toBe('error');
      expect(call.headers['http-referer']).toBeUndefined();
      expect(call.headers['x-title']).toBeUndefined();
    }
  });

  it('sweeps expired entries and enforces LRU cap on passwordFailureTracker', async () => {
    passwordFailureTracker.clear();
    const t0 = 1_700_000_000_000;

    // 1. Expired entries are swept and do not count toward active rate limits
    recordPasswordFailure('10.0.0.1:u1', t0, 1000);
    recordPasswordFailure('10.0.0.2:u2', t0, 60_000);
    expect(passwordFailureTracker.size).toBe(2);

    const swept = sweepExpiredPasswordFailures(t0 + 1000);
    expect(swept).toBe(1);
    expect(passwordFailureTracker.has('10.0.0.1:u1')).toBe(false);
    expect(passwordFailureTracker.has('10.0.0.2:u2')).toBe(true);

    passwordFailureTracker.clear();

    // 2. Filling past MAX_PASSWORD_FAILURE_TRACKER_ENTRIES sweeps expired entries before evicting active ones
    const half = Math.floor(MAX_PASSWORD_FAILURE_TRACKER_ENTRIES / 2);
    for (let i = 0; i < half; i += 1) {
      recordPasswordFailure(`expired-${i}`, t0, 1000);
    }
    for (let i = 0; i < MAX_PASSWORD_FAILURE_TRACKER_ENTRIES; i += 1) {
      recordPasswordFailure(`active-${i}`, t0 + 5000, 60_000);
    }
    expect(passwordFailureTracker.size).toBe(MAX_PASSWORD_FAILURE_TRACKER_ENTRIES);
    for (let i = 0; i < half; i += 1) {
      expect(passwordFailureTracker.has(`expired-${i}`)).toBe(false);
    }

    // 3. LRU eviction: reading active-0 refreshes its recency, so inserting one more evicts active-1 instead
    expect(getPasswordFailureRecord('active-0', t0 + 5001)?.count).toBe(1);
    recordPasswordFailure('active-overflow', t0 + 5002, 60_000);
    expect(passwordFailureTracker.size).toBe(MAX_PASSWORD_FAILURE_TRACKER_ENTRIES);
    expect(passwordFailureTracker.has('active-0')).toBe(true);
    expect(passwordFailureTracker.has('active-1')).toBe(false);
    expect(passwordFailureTracker.has('active-overflow')).toBe(true);

    // 4. Route-level check: expired record allows attempts again and successful change clears it
    passwordFailureTracker.clear();
    const dir = makeTempDir('rokbot-p2-pw-');
    const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
    cleanups.push(() => server.stop());
    server.auth.setupFirstRun({ username: 'admin', password: 'password-1234' });
    const member = server.auth.createUser({ username: 'bob', password: 'bob-password-1', role: 'member' });
    await server.start(false);
    const token = server.auth.login({ username: 'bob', password: 'bob-password-1', deviceName: 'Test' }).token;

    // Seed an already-expired 10-failure entry for bob
    passwordFailureTracker.set(`::ffff:127.0.0.1:${member.id}`, { count: 10, resetAtMs: Date.now() - 10 });
    passwordFailureTracker.set(`127.0.0.1:${member.id}`, { count: 10, resetAtMs: Date.now() - 10 });

    const okRes = await fetch(`${server.url}/local/account/password`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'bob-password-1', newPassword: 'bob-password-2' }),
    });
    expect(okRes.status).toBe(200);
    expect(passwordFailureTracker.has(`127.0.0.1:${member.id}`)).toBe(false);
    expect(passwordFailureTracker.has(`::ffff:127.0.0.1:${member.id}`)).toBe(false);
  });

  it('sweeps expired entries and enforces LRU cap on hot-plug registryCache', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    clearRegistryCache();

    const fetchSpy = vi.fn(async (input: string | URL) => {
      const u = String(input);
      return new Response(
        JSON.stringify({
          plugins: [{ id: 'demo-plugin', name: u, version: '1.0.0' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const regUrl = (i: number) => `https://reg-${i}.example.com/registry.json`;

    // 1. Populate cache and verify TTL expiration sweep
    await fetchRemoteRegistryItems([{ url: regUrl(0) }], { fetchImpl: fetchSpy as unknown as typeof fetch });
    expect(getRegistryCacheSize()).toBe(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Within TTL -> cache hit
    await fetchRemoteRegistryItems([{ url: regUrl(0) }], { fetchImpl: fetchSpy as unknown as typeof fetch });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Past TTL -> expired entry swept and re-fetched
    vi.advanceTimersByTime(REGISTRY_CACHE_TTL_MS + 1);
    await fetchRemoteRegistryItems([{ url: regUrl(1) }], { fetchImpl: fetchSpy as unknown as typeof fetch });
    expect(getRegistryCacheSize()).toBe(1);

    // 2. Fill to MAX_REGISTRY_CACHE_ENTRIES and verify LRU eviction
    clearRegistryCache();
    fetchSpy.mockClear();

    const batch = Array.from({ length: MAX_REGISTRY_CACHE_ENTRIES }, (_, i) => ({ url: regUrl(i) }));
    await fetchRemoteRegistryItems(batch, { fetchImpl: fetchSpy as unknown as typeof fetch });
    expect(getRegistryCacheSize()).toBe(MAX_REGISTRY_CACHE_ENTRIES);
    expect(fetchSpy).toHaveBeenCalledTimes(MAX_REGISTRY_CACHE_ENTRIES);

    // Touch reg-0 so it becomes most-recently-used; reg-1 becomes least-recently-used
    await fetchRemoteRegistryItems([{ url: regUrl(0) }], { fetchImpl: fetchSpy as unknown as typeof fetch });
    expect(fetchSpy).toHaveBeenCalledTimes(MAX_REGISTRY_CACHE_ENTRIES);

    // Insert one more registry -> size stays capped and reg-1 is evicted while reg-0 stays cached
    await fetchRemoteRegistryItems([{ url: regUrl(MAX_REGISTRY_CACHE_ENTRIES) }], {
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(getRegistryCacheSize()).toBe(MAX_REGISTRY_CACHE_ENTRIES);
    expect(fetchSpy).toHaveBeenCalledTimes(MAX_REGISTRY_CACHE_ENTRIES + 1);

    // reg-0 is still a cache hit (no new fetch)
    await fetchRemoteRegistryItems([{ url: regUrl(0) }], { fetchImpl: fetchSpy as unknown as typeof fetch });
    expect(fetchSpy).toHaveBeenCalledTimes(MAX_REGISTRY_CACHE_ENTRIES + 1);

    // reg-1 was evicted, so fetching it triggers a network request
    await fetchRemoteRegistryItems([{ url: regUrl(1) }], { fetchImpl: fetchSpy as unknown as typeof fetch });
    expect(fetchSpy).toHaveBeenCalledTimes(MAX_REGISTRY_CACHE_ENTRIES + 2);
  });
});
