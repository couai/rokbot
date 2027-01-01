import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExternalMemoryProviderConfigSchema } from '@rokbot/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { HybridMemoryEngine, MemoryExtractionController } from '../src/kernel/engine/index.js';
import { MemoryLifecycleScheduler } from '../src/kernel/engine/memory-extractor.js';
import { MemoryRuntimeManager } from '../src/kernel/engine/memory-manager.js';
import { createExternalMemoryProvider } from '../src/kernel/engine/memory-providers.js';
import { safeJsonRequest, combinedSignal } from '../src/kernel/engine/memory-providers/transport.js';
import { dedupeHindsightHits } from '../src/kernel/engine/memory-providers/recall.js';
import { ADMIN_UI_CAP_WEBHOOKS_MEMORY_JS } from '../src/server/admin-ui/capabilities/webhooks-memory.js';
import { createHostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function createTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-hindsight-mem-'));
  const db = new HostDatabase(dir);
  const now = Date.now();
  const admin = {
    id: 'user-1',
    username: 'admin',
    displayName: 'Admin',
    role: 'admin' as const,
    passwordHash: 'hash',
    avatarDataUrl: null,
    createdAtMs: now,
    updatedAtMs: now,
  };
  db.insertUser(admin);
  const agent = {
    id: 'agent-1',
    ownerUserId: admin.id,
    name: 'TestBot',
    title: 'Test',
    description: '',
    role: 'assistant',
    avatarPath: null,
    avatarVersion: 1,
    avatarShape: 'circle',
    avatarColor: '#000',
    isActive: true,
    isRunning: false,
    isComposingMessage: false,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAtMs: 0,
    lastActivityAtMs: 0,
    awaitingUserResponse: null,
    activeProgress: null,
    notificationsEnabled: true,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: false,
    voice: {},
    createdAtMs: now,
    updatedAtMs: now,
  };
  db.insertAgent(agent);
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db, admin, agent };
}

async function bootTestServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-hindsight-srv-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: true,
    boxMode: 'host',
    hostBoxWorkspaceDir: path.join(dir, 'workspace'),
  });
  await server.start(false);
  cleanups.push(async () => {
    server.kernel.backgroundJobs.shutdownAll();
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const adminUser = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'password123',
  });
  const loginRes = await fetch(`${server.url}/admin/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', password: 'password123' }),
  });
  const adminCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
  const adminHeaders = {
    'content-type': 'application/json',
    cookie: adminCookie,
    'x-rokbot-csrf': '1',
  };
  return { dir, server, adminUser, adminCookie, adminHeaders };
}

describe('Hindsight memory provider & allowPrivateNetworks fixes (#756, #757, #758)', () => {
  it('#756: Hindsight retain() sends tags at top level and keeps metadata as string map', async () => {
    const captured: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (!(url.endsWith('/config') && method === 'PATCH')) {
        captured.push({ url, method, body });
      }
      return Response.json({ success: true, items_count: 2 });
    }) as unknown as typeof fetch;

    const cfg = ExternalMemoryProviderConfigSchema.parse({
      provider: 'hindsight',
      mode: 'recall_and_write',
      baseUrl: 'https://hindsight.example.com',
      allowLocalhost: false,
      allowPrivateNetworks: false,
    });
    const adapter = createExternalMemoryProvider(cfg, 'hs-key', {
      fetchImpl: mockFetch,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    })!;

    const res = await adapter.retain({
      userId: 'u1',
      agentId: 'a1',
      scope: 'agent',
      items: [
        { content: '退票手续费每张 23 元', category: 'fact', title: '退票规则', tags: ['fee', 'refund', '  '] },
        { content: '无标签条目', category: 'preference', tags: [] },
      ],
    });
    expect(res.ok).toBe(true);
    expect(res.written).toBe(2);
    expect(captured).toHaveLength(1);

    const items = captured[0]!.body.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(2);
    expect(items[0]).toEqual({
      content: '退票手续费每张 23 元',
      context: 'fact',
      tags: ['fee', 'refund'],
      metadata: {
        source: 'rokbot',
        scope: 'agent',
        title: '退票规则',
      },
    });
    expect('tags' in (items[0]!.metadata as Record<string, unknown>)).toBe(false);
    expect(Object.values(items[0]!.metadata as Record<string, unknown>).every((v) => typeof v === 'string')).toBe(true);

    expect(items[1]).toEqual({
      content: '无标签条目',
      context: 'preference',
      metadata: {
        source: 'rokbot',
        scope: 'agent',
      },
    });
    expect('tags' in items[1]!).toBe(false);
  });

  it('#756: ManageMemory add/replace with tags forwards top-level tags through retainBestEffort and logs sanitized warning on failure', async () => {
    const { db, admin, agent } = createTempDb();
    const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
    let forceStatus = 200;
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (!(url.endsWith('/config') && method === 'PATCH')) {
        captured.push({ url, body });
      }
      if (forceStatus !== 200) {
        return new Response(
          JSON.stringify({
            detail: [{ type: 'string_type', loc: ['body', 'items', 0], input: ['secret-memory-text'] }],
          }),
          { status: forceStatus, headers: { 'content-type': 'application/json' } },
        );
      }
      return Response.json({ success: true });
    }) as unknown as typeof fetch;

    db.saveMemoryConfig({
      externalProvider: {
        provider: 'hindsight',
        mode: 'recall_and_write',
        baseUrl: 'http://10.10.10.108:8888',
        allowLocalhost: false,
        allowPrivateNetworks: true,
      },
    });

    const mgr = new MemoryRuntimeManager({
      db,
      getVaultPlaintexts: () => [],
      fetchImpl: mockFetch,
    });

    await mgr.retainBestEffort({
      agentId: agent.id,
      userId: admin.id,
      scope: 'agent',
      items: [{ content: '退票手续费每张 23 元', category: 'fact', tags: ['RokBot', '退票'] }],
    });
    expect(captured).toHaveLength(1);
    const firstItem = (captured[0]!.body.items as Array<Record<string, unknown>>)[0]!;
    expect(firstItem.tags).toEqual(['RokBot', '退票']);
    expect((firstItem.metadata as Record<string, unknown>).tags).toBeUndefined();

    // Verify failure observability without leaking content
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    forceStatus = 422;
    for (let i = 0; i < 3; i++) {
      await mgr.retainBestEffort({
        agentId: agent.id,
        userId: admin.id,
        scope: 'agent',
        items: [{ content: 'secret-memory-text-do-not-log', category: 'fact', tags: ['private-tag'] }],
      });
    }
    const warnings = warnSpy.mock.calls.map((c) => String(c[0]));
    const retainWarnings = warnings.filter((w) => w.includes('[rokbot-memory] external retain failed'));
    const breakerWarnings = warnings.filter((w) => w.includes('[rokbot-memory] circuit breaker opened'));
    expect(retainWarnings).toHaveLength(3);
    expect(breakerWarnings).toHaveLength(1);
    for (const w of warnings) {
      expect(w).not.toContain('secret-memory-text');
      expect(w).not.toContain('private-tag');
    }
    for (const w of retainWarnings) {
      expect(w).toContain('provider=hindsight');
      expect(w).toContain('status=422');
    }
    expect(retainWarnings[2]).toContain('breaker=open');
    expect(breakerWarnings[0]).toContain('#retain');
  });

  it('#758: Hindsight recall/prefetch/testConnection never send `limit`, map budget/max_tokens, and slice hits client-side', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockResults = Array.from({ length: 12 }, (_, idx) => ({
      id: `hs-${idx}`,
      text: `Hindsight fact #${idx}: ${'x'.repeat(240)}`,
      score: 1 - idx * 0.05,
    }));
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (!(url.endsWith('/config') && method === 'PATCH')) {
        requests.push({ url, body });
      }
      return Response.json({ results: mockResults });
    }) as unknown as typeof fetch;

    const cfg = ExternalMemoryProviderConfigSchema.parse({
      provider: 'hindsight',
      mode: 'recall_only',
      baseUrl: 'https://hindsight.example.com',
      allowLocalhost: false,
      allowPrivateNetworks: false,
      prefetchEnabled: true,
      prefetchTimeoutMs: 1200,
    });
    const adapter = createExternalMemoryProvider(cfg, null, {
      fetchImpl: mockFetch,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    })!;

    // 1. testConnection must not send limit
    const testRes = await adapter.testConnection();
    expect(testRes.ok).toBe(true);
    expect('limit' in requests[0]!.body).toBe(false);
    expect(requests[0]!.body).toMatchObject({ query: 'ping', budget: 'low' });

    // 2. recall with small limit <= 4 -> budget: 'low', no limit on wire, sliced to 3
    requests.length = 0;
    const smallHits = await adapter.recall({
      userId: 'u1',
      agentId: 'a1',
      scope: 'agent',
      query: '退票手续费',
      limit: 3,
    });
    expect(smallHits).toHaveLength(3);
    expect('limit' in requests[0]!.body).toBe(false);
    expect(requests[0]!.body.budget).toBe('low');
    expect(typeof requests[0]!.body.max_tokens).toBe('number');

    // 3. recall with limit=8 -> budget: 'mid', no limit on wire, sliced to 8
    requests.length = 0;
    const midHits = await adapter.recall({
      userId: 'u1',
      agentId: 'a1',
      scope: 'agent',
      query: '退票手续费',
      limit: 8,
    });
    expect(midHits).toHaveLength(8);
    expect('limit' in requests[0]!.body).toBe(false);
    expect(requests[0]!.body.budget).toBe('mid');

    // 4. prefetch -> budget: 'low', max_tokens <= 1024, no limit on wire, sliced to 6
    requests.length = 0;
    const prefetchHits = await adapter.prefetch!({
      userId: 'u1',
      agentId: 'a1',
      scope: 'agent',
      query: '退票手续费',
      limit: 6,
    });
    expect(prefetchHits).toHaveLength(6);
    expect('limit' in requests[0]!.body).toBe(false);
    expect(requests[0]!.body.budget).toBe('low');
    expect(Number(requests[0]!.body.max_tokens)).toBeLessThanOrEqual(1024);

    // 5. prefetchForTurn preserves 1600-char section budget & 1.2s timeout behavior
    const { db, admin, agent } = createTempDb();
    db.saveMemoryConfig({
      externalProvider: {
        provider: 'hindsight',
        mode: 'recall_only',
        baseUrl: 'https://hindsight.example.com',
        allowLocalhost: false,
        prefetchEnabled: true,
        prefetchTimeoutMs: 1200,
      },
    });
    requests.length = 0;
    const mgr = new MemoryRuntimeManager({
      db,
      getVaultPlaintexts: () => [],
      fetchImpl: mockFetch,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    const section = await mgr.prefetchForTurn({
      agentId: agent.id,
      userId: admin.id,
      query: '退票手续费规则',
    });
    expect(section).not.toBeNull();
    expect(section!).toContain('<external-memory-data provider="Hindsight">');
    for (const r of requests) {
      expect('limit' in r.body).toBe(false);
      expect(r.body.budget).toBe('low');
    }
    const bodyLines = section!.split('\n').filter((l) => l.startsWith('- '));
    expect(bodyLines.join('\n').length).toBeLessThanOrEqual(1600);

    // 6. RecallMemory semantics: limit <= 10 enforced client-side even if upstream returns 12 items
    const recalled = await mgr.recall({
      scope: 'agent',
      agentId: agent.id,
      userId: admin.id,
      query: '退票手续费',
      limit: 25,
    });
    expect(recalled).toHaveLength(10);
  });

  it('#757: allowPrivateNetworks defaults to false, gates RFC1918/CGNAT/ULA in transport & all HTTP adapters, and keeps metadata/loopback strict', async () => {
    const parsedDefault = ExternalMemoryProviderConfigSchema.parse({});
    expect(parsedDefault.allowPrivateNetworks).toBe(false);
    expect(parsedDefault.allowLocalhost).toBe(true);

    const okFetch = vi.fn(async () => Response.json({ ok: true, results: [] })) as unknown as typeof fetch;

    // 1. Direct safeJsonRequest checks across RFC1918, CGNAT, ULA, metadata, and loopback
    for (const privateUrl of [
      'http://10.10.10.108:8888/v1/default/banks/rokbot/memories/recall',
      'http://192.168.1.50:8080/recall',
      'http://172.16.0.10:8080/recall',
      'http://100.64.0.1:8080/recall',
      'http://[fd12:3456::1]:8888/recall',
    ]) {
      await expect(
        safeJsonRequest({
          url: privateUrl,
          method: 'POST',
          headers: {},
          body: { query: 'ping' },
          allowLocalhost: true,
          allowPrivateNetworks: false,
          fetchImpl: okFetch,
        }),
      ).rejects.toThrow(/SSRF blocked/i);

      const allowed = await safeJsonRequest({
        url: privateUrl,
        method: 'POST',
        headers: {},
        body: { query: 'ping' },
        allowLocalhost: false,
        allowPrivateNetworks: true,
        fetchImpl: okFetch,
      });
      expect(allowed.ok).toBe(true);
    }

    // Hostname resolving to LAN IP (like 10.10.10.108.nip.io) follows allowPrivateNetworks
    const lanDnsLookup = async () => [{ address: '10.10.10.108', family: 4 }];
    await expect(
      safeJsonRequest({
        url: 'http://10.10.10.108.nip.io:8888/recall',
        method: 'POST',
        headers: {},
        allowLocalhost: true,
        allowPrivateNetworks: false,
        fetchImpl: okFetch,
        lookupFn: lanDnsLookup,
      }),
    ).rejects.toThrow(/SSRF blocked/i);
    const nipOk = await safeJsonRequest({
      url: 'http://10.10.10.108.nip.io:8888/recall',
      method: 'POST',
      headers: {},
      allowLocalhost: false,
      allowPrivateNetworks: true,
      fetchImpl: okFetch,
      lookupFn: lanDnsLookup,
    });
    expect(nipOk.ok).toBe(true);

    // Cloud metadata & link-local remain strictly blocked even when allowLocalhost=true AND allowPrivateNetworks=true
    for (const blockedUrl of [
      'http://169.254.169.254/latest/meta-data/',
      'http://169.254.10.20/health',
      'http://[fe80::1]/health',
      'http://metadata.google.internal/computeMetadata/v1/',
    ]) {
      await expect(
        safeJsonRequest({
          url: blockedUrl,
          method: 'GET',
          headers: {},
          allowLocalhost: true,
          allowPrivateNetworks: true,
          fetchImpl: okFetch,
        }),
      ).rejects.toThrow(/SSRF blocked/i);
    }
    await expect(
      safeJsonRequest({
        url: 'https://rebind-meta.example.test/recall',
        method: 'GET',
        headers: {},
        allowLocalhost: true,
        allowPrivateNetworks: true,
        fetchImpl: okFetch,
        lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
    ).rejects.toThrow(/SSRF blocked/i);

    // Loopback remains strictly gated by allowLocalhost even when allowPrivateNetworks=true
    for (const loopbackUrl of ['http://127.0.0.1:8888/recall', 'http://localhost:8888/recall', 'http://[::1]:8888/recall']) {
      await expect(
        safeJsonRequest({
          url: loopbackUrl,
          method: 'GET',
          headers: {},
          allowLocalhost: false,
          allowPrivateNetworks: true,
          fetchImpl: okFetch,
        }),
      ).rejects.toThrow(/SSRF blocked/i);
    }

    // 2. Adapters thread allowPrivateNetworks (hindsight, mem0, honcho, http_custom)
    for (const provider of ['hindsight', 'mem0', 'honcho', 'http_custom'] as const) {
      const blockedAdapter = createExternalMemoryProvider(
        ExternalMemoryProviderConfigSchema.parse({
          provider,
          baseUrl: 'http://10.10.10.108:8888',
          allowLocalhost: true,
          allowPrivateNetworks: false,
        }),
        null,
        { fetchImpl: okFetch },
      )!;
      const blockedTest = await blockedAdapter.testConnection();
      expect(blockedTest.ok).toBe(false);
      expect(blockedTest.detail).toMatch(/SSRF blocked/i);

      const allowedAdapter = createExternalMemoryProvider(
        ExternalMemoryProviderConfigSchema.parse({
          provider,
          baseUrl: 'http://10.10.10.108:8888',
          allowLocalhost: false,
          allowPrivateNetworks: true,
        }),
        null,
        { fetchImpl: okFetch },
      )!;
      const allowedTest = await allowedAdapter.testConnection();
      expect(allowedTest.ok).toBe(true);
    }
  });

  it('#757: Admin /memory/config, /memory/provider/test, and Admin UI enforce and expose allowPrivateNetworks', async () => {
    const { server, adminCookie, adminHeaders } = await bootTestServer();

    // 1. Default disallow: 10.10.10.108 rejected on PUT /admin/api/memory/config
    const blockedPut = await fetch(`${server.url}/admin/api/memory/config`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        externalProvider: {
          provider: 'hindsight',
          baseUrl: 'http://10.10.10.108:8888',
          allowLocalhost: true,
        },
      }),
    });
    expect(blockedPut.status).toBe(400);
    const blockedErr = (await blockedPut.json()) as { error: string };
    expect(blockedErr.error).toMatch(/SSRF blocked/i);

    // 2. Enabling allowPrivateNetworks allows saving 10.10.10.108 and persists it
    const allowedPut = await fetch(`${server.url}/admin/api/memory/config`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        externalProvider: {
          provider: 'hindsight',
          mode: 'recall_and_write',
          baseUrl: 'http://10.10.10.108:8888',
          allowLocalhost: false,
          allowPrivateNetworks: true,
        },
      }),
    });
    expect(allowedPut.status).toBe(200);
    const savedJson = (await allowedPut.json()) as {
      config: { externalProvider: { allowPrivateNetworks: boolean; allowLocalhost: boolean; baseUrl: string } };
    };
    expect(savedJson.config.externalProvider.allowPrivateNetworks).toBe(true);
    expect(savedJson.config.externalProvider.allowLocalhost).toBe(false);

    const getRes = await fetch(`${server.url}/admin/api/memory/config`, {
      headers: { cookie: adminCookie },
    });
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as typeof savedJson;
    expect(getJson.config.externalProvider.allowPrivateNetworks).toBe(true);

    // 3. Even with allowPrivateNetworks=true, cloud metadata & loopback (when allowLocalhost=false) remain rejected
    const metaPut = await fetch(`${server.url}/admin/api/memory/config`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        externalProvider: {
          provider: 'hindsight',
          baseUrl: 'http://169.254.169.254/latest/meta-data/',
          allowLocalhost: true,
          allowPrivateNetworks: true,
        },
      }),
    });
    expect(metaPut.status).toBe(400);

    const loopbackPut = await fetch(`${server.url}/admin/api/memory/config`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        externalProvider: {
          provider: 'hindsight',
          baseUrl: 'http://127.0.0.1:8888',
          allowLocalhost: false,
          allowPrivateNetworks: true,
        },
      }),
    });
    expect(loopbackPut.status).toBe(400);

    // 4. POST /admin/api/memory/provider/test respects allowPrivateNetworks override & metadata block
    const testBlocked = await fetch(`${server.url}/admin/api/memory/provider/test`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        provider: 'hindsight',
        baseUrl: 'http://10.10.10.108:8888',
        allowLocalhost: true,
        allowPrivateNetworks: false,
      }),
    });
    expect(testBlocked.status).toBe(200);
    const testBlockedJson = (await testBlocked.json()) as { ok: boolean; detail: string };
    expect(testBlockedJson.ok).toBe(false);
    expect(testBlockedJson.detail).toMatch(/SSRF blocked/i);

    const testMetaBlocked = await fetch(`${server.url}/admin/api/memory/provider/test`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        provider: 'hindsight',
        baseUrl: 'http://169.254.169.254/latest',
        allowLocalhost: true,
        allowPrivateNetworks: true,
      }),
    });
    expect(testMetaBlocked.status).toBe(200);
    const testMetaJson = (await testMetaBlocked.json()) as { ok: boolean; detail: string };
    expect(testMetaJson.ok).toBe(false);
    expect(testMetaJson.detail).toMatch(/SSRF blocked/i);

    // 5. Admin UI renders the allowPrivateNetworks toggle next to allowLocalhost
    expect(ADMIN_UI_CAP_WEBHOOKS_MEMORY_JS).toContain('memExtAllowLocal');
    expect(ADMIN_UI_CAP_WEBHOOKS_MEMORY_JS).toContain('memExtAllowPrivate');
    expect(ADMIN_UI_CAP_WEBHOOKS_MEMORY_JS).toContain('allowPrivateNetworks');
  });

  it('#756 & #758 end-to-end via ManageMemory / RecallMemory tools with Hindsight provider', async () => {
    const { server, adminUser } = await bootTestServer();
    const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (!(url.endsWith('/config') && method === 'PATCH')) {
        calls.push({ url, method, body });
      }
      if (url.endsWith('/memories/recall')) {
        return Response.json({
          results: Array.from({ length: 14 }, (_, i) => ({
            id: `ext-hs-${i}`,
            text: `External Hindsight fact #${i}`,
            score: 0.9 - i * 0.01,
          })),
        });
      }
      return Response.json({ success: true });
    }) as unknown as typeof fetch;

    server.db.saveMemoryConfig({
      externalProvider: {
        provider: 'hindsight',
        mode: 'recall_and_write',
        baseUrl: 'https://hindsight.example.com',
        allowLocalhost: false,
        allowPrivateNetworks: false,
      },
    });
    // Inject mocked fetchImpl and lookupFn into kernel.memoryManager for end-to-end tool test
    const deps = (server.kernel.memoryManager as unknown as { deps: { fetchImpl?: typeof fetch; lookupFn?: unknown } }).deps;
    deps.fetchImpl = mockFetch;
    deps.lookupFn = async () => [{ address: '93.184.216.34', family: 4 }];

    const addRes = await server.kernel.tools.execute('main', adminUser.id, 'ManageMemory', {
      action: 'add',
      scope: 'agent',
      category: 'fact',
      content: 'RokBot 退票手续费每张 23 元',
      tags: ['RokBot', '退票', '手续费'],
    });
    expect(addRes.isError).toBeFalsy();
    const addedId = (addRes.output as { item: { id: string } }).item.id;
    await vi.waitFor(() => expect(calls.length).toBe(1));
    const retainItem = (calls[0]!.body.items as Array<Record<string, unknown>>)[0]!;
    expect(retainItem.document_id).toBe(addedId);
    expect(retainItem.tags).toEqual(['RokBot', '退票', '手续费']);
    expect(retainItem.metadata).toEqual({ source: 'rokbot', scope: 'agent' });

    calls.length = 0;
    const recallRes = await server.kernel.tools.execute('main', adminUser.id, 'RecallMemory', {
      scope: 'agent',
      query: '退票手续费',
      limit: 25,
    });
    expect(recallRes.isError).toBeFalsy();
    expect(calls).toHaveLength(1);
    expect('limit' in calls[0]!.body).toBe(false);
    expect(calls[0]!.body.budget).toBe('mid');
    const extItems = (recallRes.output as { externalItems?: unknown[] }).externalItems ?? [];
    expect(extItems).toHaveLength(10);

    // #761: ManageMemory replace sequentializes forget(previousId) -> retain(newId), and remove calls DELETE /documents/{id}
    calls.length = 0;
    const replaceRes = await server.kernel.tools.execute('main', adminUser.id, 'ManageMemory', {
      action: 'replace',
      scope: 'agent',
      itemId: addedId,
      content: 'RokBot 退票手续费每张 25 元',
      tags: ['RokBot', '退票'],
    });
    expect(replaceRes.isError).toBeFalsy();
    const replacedId = (replaceRes.output as { item: { id: string } }).item.id;
    await vi.waitFor(() => expect(calls.length).toBe(2));
    expect(calls[0]!.method).toBe('DELETE');
    expect(calls[0]!.url).toContain(`/documents/${encodeURIComponent(addedId)}`);
    expect(calls[1]!.method).toBe('POST');
    expect((calls[1]!.body.items as Array<Record<string, unknown>>)[0]!.document_id).toBe(replacedId);

    calls.length = 0;
    const removeRes = await server.kernel.tools.execute('main', adminUser.id, 'ManageMemory', {
      action: 'remove',
      scope: 'agent',
      itemId: replacedId,
    });
    expect(removeRes.isError).toBeFalsy();
    await vi.waitFor(() => expect(calls.length).toBe(1));
    expect(calls[0]!.method).toBe('DELETE');
    expect(calls[0]!.url).toContain(`/documents/${encodeURIComponent(replacedId)}`);
  });

  it('#761: HindsightAdapter retain sends document_id and forget deletes /documents/{id} (handling 200 units=0, 404, 405)', async () => {
    const requests: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    let deleteStatus = 200;
    let deletePayload: Record<string, unknown> = { document_id: 'mem-abc-123', memory_units_deleted: 0 };

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (!(url.endsWith('/config') && method === 'PATCH')) {
        requests.push({ url, method, body });
      }
      if (method === 'DELETE') {
        return new Response(JSON.stringify(deletePayload), {
          status: deleteStatus,
          headers: { 'content-type': 'application/json' },
        });
      }
      return Response.json({ success: true });
    }) as unknown as typeof fetch;

    const cfg = ExternalMemoryProviderConfigSchema.parse({
      provider: 'hindsight',
      mode: 'recall_and_write',
      baseUrl: 'https://hindsight.example.com',
      allowLocalhost: false,
      allowPrivateNetworks: false,
    });
    const adapter = createExternalMemoryProvider(cfg, 'hs-key', {
      fetchImpl: mockFetch,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    })!;

    // retain with id sends document_id
    await adapter.retain({
      userId: 'u1',
      agentId: 'a1',
      scope: 'agent',
      items: [{ id: 'mem-abc-123', content: 'Remember document id', category: 'fact' }],
    });
    expect((requests[0]!.body.items as Array<Record<string, unknown>>)[0]!.document_id).toBe('mem-abc-123');

    // forget with mem- prefix is NOT skipped and calls DELETE /documents/{id}
    requests.length = 0;
    const del200 = await adapter.forget!({
      userId: 'u1',
      agentId: 'a1',
      scope: 'agent',
      itemId: 'mem-abc-123',
      content: 'Remember document id',
    });
    expect(del200).toMatchObject({ ok: true, deleted: 1 });
    expect(requests[0]!.method).toBe('DELETE');
    expect(requests[0]!.url).toBe('https://hindsight.example.com/v1/default/banks/agent%3Aa1/documents/mem-abc-123');

    // 404 is treated idempotently without tripping breaker
    deleteStatus = 404;
    deletePayload = { detail: 'Not found' };
    const del404 = await adapter.forget!({
      userId: 'u1',
      agentId: 'a1',
      scope: 'agent',
      itemId: 'mem-legacy-missing',
    });
    expect(del404).toMatchObject({ ok: true, deleted: 0, statusCode: 404 });

    // 405 / 500 surfaces ok: false with statusCode
    deleteStatus = 405;
    deletePayload = { detail: 'Method Not Allowed' };
    const del405 = await adapter.forget!({
      userId: 'u1',
      agentId: 'a1',
      scope: 'agent',
      itemId: 'mem-abc-123',
    });
    expect(del405).toMatchObject({ ok: false, deleted: 0, statusCode: 405 });
  });

  it('#760: circuit breakers are isolated per operation, prefetch uses soft timeout (threshold 10), and open/recover logs are emitted', async () => {
    const { db, admin, agent } = createTempDb();
    let retainStatus = 422;
    let recallCalls = 0;
    let prefetchDelayMs = 0;
    let prefetchAborted = false;

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.endsWith('/memories') && method === 'POST') {
        return new Response(JSON.stringify({ detail: 'bad payload secret-do-not-log' }), {
          status: retainStatus,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/memories/recall')) {
        recallCalls += 1;
        if (prefetchDelayMs > 0) {
          init?.signal?.addEventListener('abort', () => {
            prefetchAborted = true;
          });
          await new Promise((r) => setTimeout(r, prefetchDelayMs));
        }
        return Response.json({ results: [{ id: 'hs-1', text: 'Healthy recall hit' }] });
      }
      return Response.json({ document_id: 'mem-1', memory_units_deleted: 1 });
    }) as unknown as typeof fetch;

    db.saveMemoryConfig({
      externalProvider: {
        provider: 'hindsight',
        mode: 'recall_and_write',
        baseUrl: 'https://hindsight.example.com',
        allowLocalhost: false,
        prefetchEnabled: true,
        prefetchTimeoutMs: 200,
      },
    });

    const mgr = new MemoryRuntimeManager({
      db,
      getVaultPlaintexts: () => [],
      fetchImpl: mockFetch,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // 1. 3 retain failures open ONLY #retain breaker and log breaker opened
    for (let i = 0; i < 3; i++) {
      await mgr.retainBestEffort({
        agentId: agent.id,
        userId: admin.id,
        scope: 'agent',
        items: [{ content: `sensitive-fact-${i}`, category: 'fact' }],
      });
    }
    const statusAfterRetain = mgr.getBreakerStatus();
    expect(statusAfterRetain.find((s) => s.op === 'retain')?.isOpen).toBe(true);
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('circuit breaker opened') && String(c[0]).includes('#retain'))).toBe(true);

    // #retain open does NOT block recall, prefetch, or forget
    const hits = await mgr.recall({ scope: 'agent', agentId: agent.id, userId: admin.id, query: 'healthy' });
    expect(hits).toHaveLength(1);
    const pref = await mgr.prefetchForTurn({ agentId: agent.id, userId: admin.id, query: 'healthy query' });
    expect(pref).toContain('Healthy recall hit');
    await mgr.propagateForget({ agentId: agent.id, userId: admin.id, scope: 'agent', itemId: 'mem-1' });

    // 2. 3 slow prefetches (> 200ms) use soft timeout (no abort), log timeout, and do NOT trip #prefetch
    warnSpy.mockClear();
    prefetchDelayMs = 280;
    const callsBeforeSlow = recallCalls;
    for (let i = 0; i < 3; i++) {
      const slowRes = await mgr.prefetchForTurn({ agentId: agent.id, userId: admin.id, query: `slow query ${i}` });
      expect(slowRes).toBeNull();
    }
    expect(prefetchAborted).toBe(false);
    expect(warnSpy.mock.calls.filter((c) => String(c[0]).includes('prefetch timed out')).length).toBe(3);
    expect(mgr.getBreakerStatus().find((s) => s.op === 'prefetch')?.isOpen).toBe(false);

    // Fast prefetch still runs on the 4th turn (not blocked after 3 slow calls)
    prefetchDelayMs = 0;
    const fastAfterSlow = await mgr.prefetchForTurn({ agentId: agent.id, userId: admin.id, query: 'fast again' });
    expect(fastAfterSlow).toContain('Healthy recall hit');
    expect(recallCalls).toBeGreaterThan(callsBeforeSlow + 6);

    // 3. Recovery log when #retain breaker cooldown expires and succeeds
    warnSpy.mockClear();
    retainStatus = 200;
    const breakersMap = (mgr as unknown as { breakers: Map<string, { op: string; failures: number; openUntilMs: number }> }).breakers;
    for (const [k, v] of breakersMap.entries()) {
      if (v.op === 'retain') v.openUntilMs = Date.now() - 1;
      breakersMap.set(k, v);
    }
    await mgr.retainBestEffort({
      agentId: agent.id,
      userId: admin.id,
      scope: 'agent',
      items: [{ content: 'Recovered retain item', category: 'fact' }],
    });
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('circuit breaker closed/recovered') && String(c[0]).includes('#retain'))).toBe(true);
    expect(mgr.getBreakerStatus().find((s) => s.op === 'retain')).toBeUndefined();
    for (const c of warnSpy.mock.calls) {
      expect(String(c[0])).not.toContain('sensitive-fact');
      expect(String(c[0])).not.toContain('Recovered retain item');
    }
  });

  it('#763: forgetOwner cleans external banks/memories on agent & user deletion without blocking local delete on failure', async () => {
    // 1. Adapter-level forgetOwner across hindsight, mem0, honcho, supermemory, http_custom
    const adapterCalls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    const adapterFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      adapterCalls.push({ url, method, body });
      if (url.includes('/v3/search')) {
        return Response.json({ results: [{ id: 'sm-doc-1' }] });
      }
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;
    const lookupPublic = async () => [{ address: '93.184.216.34', family: 4 }];

    const hindsight = createExternalMemoryProvider(
      ExternalMemoryProviderConfigSchema.parse({
        provider: 'hindsight',
        mode: 'recall_and_write',
        baseUrl: 'https://hindsight.example.com',
        namespace: 'rokbot',
        allowLocalhost: false,
      }),
      'hs-key',
      { fetchImpl: adapterFetch, lookupFn: lookupPublic },
    )!;
    expect(await hindsight.forgetOwner!({ scope: 'agent', ownerId: 'bot-9' })).toMatchObject({ ok: true, deleted: 1 });
    expect(adapterCalls.at(-1)).toMatchObject({
      method: 'DELETE',
      url: 'https://hindsight.example.com/v1/default/banks/rokbot%3Aagent%3Abot-9',
    });

    const mem0 = createExternalMemoryProvider(
      ExternalMemoryProviderConfigSchema.parse({
        provider: 'mem0',
        mode: 'recall_and_write',
        baseUrl: 'https://mem0.example.com',
        allowLocalhost: false,
      }),
      null,
      { fetchImpl: adapterFetch, lookupFn: lookupPublic },
    )!;
    expect(await mem0.forgetOwner!({ scope: 'user', ownerId: 'user-9' })).toMatchObject({ ok: true, deleted: 1 });
    expect(adapterCalls.at(-1)).toMatchObject({
      method: 'DELETE',
      url: 'https://mem0.example.com/v1/memories/?user_id=user-9',
    });

    const honcho = createExternalMemoryProvider(
      ExternalMemoryProviderConfigSchema.parse({
        provider: 'honcho',
        mode: 'recall_and_write',
        baseUrl: 'https://honcho.example.com',
        namespace: 'ws',
        allowLocalhost: false,
      }),
      null,
      { fetchImpl: adapterFetch, lookupFn: lookupPublic },
    )!;
    expect(await honcho.forgetOwner!({ scope: 'agent', ownerId: 'bot-9' })).toMatchObject({ ok: true, deleted: 1 });
    expect(adapterCalls.at(-1)).toMatchObject({
      method: 'DELETE',
      url: 'https://honcho.example.com/v2/workspaces/ws/peers/agent%3Abot-9',
    });

    const supermemory = createExternalMemoryProvider(
      ExternalMemoryProviderConfigSchema.parse({
        provider: 'supermemory',
        mode: 'recall_and_write',
        baseUrl: 'https://super.example.com',
        allowLocalhost: false,
      }),
      null,
      { fetchImpl: adapterFetch, lookupFn: lookupPublic },
    )!;
    expect(await supermemory.forgetOwner!({ scope: 'agent', ownerId: 'bot-9' })).toMatchObject({ ok: true, deleted: 1 });
    expect(adapterCalls.at(-1)).toMatchObject({
      method: 'DELETE',
      url: 'https://super.example.com/v3/documents/sm-doc-1',
    });

    const customHttp = createExternalMemoryProvider(
      ExternalMemoryProviderConfigSchema.parse({
        provider: 'http_custom',
        mode: 'recall_and_write',
        baseUrl: 'https://custom.example.com',
        allowLocalhost: false,
      }),
      null,
      { fetchImpl: adapterFetch, lookupFn: lookupPublic },
    )!;
    expect(await customHttp.forgetOwner!({ scope: 'user', ownerId: 'user-9' })).toMatchObject({ ok: true, deleted: 1 });
    expect(adapterCalls.at(-1)).toMatchObject({
      method: 'POST',
      url: 'https://custom.example.com/forget',
      body: expect.objectContaining({ scope: 'user', forgetOwner: true, ownerId: 'user-9' }),
    });

    // 2. End-to-end deleteAgents RPC & DELETE /admin/api/users/:id lifecycle hooks
    const { server, adminUser, adminHeaders } = await bootTestServer();
    const lifecycleCalls: Array<{ url: string; method: string }> = [];
    let failBankDelete = false;
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      lifecycleCalls.push({ url, method });
      if (failBankDelete) {
        return new Response(JSON.stringify({ detail: 'bank delete failed' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      return Response.json({ deleted: true });
    }) as unknown as typeof fetch;

    server.db.saveMemoryConfig({
      externalProvider: {
        provider: 'hindsight',
        mode: 'recall_and_write',
        baseUrl: 'https://hindsight.example.com',
        namespace: 'rokbot',
        allowLocalhost: false,
        forgetEnabled: true,
      },
    });
    const mmDeps = (server.kernel.memoryManager as unknown as { deps: { fetchImpl?: typeof fetch; lookupFn?: unknown } }).deps;
    mmDeps.fetchImpl = mockFetch;
    mmDeps.lookupFn = lookupPublic;

    // Create a member user with 2 owned bots
    const memberRes = await fetch(`${server.url}/admin/api/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ username: 'alice', displayName: 'Alice', password: 'password123', role: 'member' }),
    });
    expect(memberRes.status).toBe(201);
    const memberId = ((await memberRes.json()) as { user: { id: string } }).user.id;
    const now = Date.now();
    const makeBot = (id: string, ownerUserId: string) => ({
      id,
      ownerUserId,
      name: id,
      title: id,
      description: '',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 1,
      avatarShape: 'circle',
      avatarColor: '#000',
      isActive: true,
      isRunning: false,
      isComposingMessage: false,
      hasUnread: false,
      unreadCount: 0,
      lastViewedAtMs: 0,
      lastActivityAtMs: 0,
      awaitingUserResponse: null,
      activeProgress: null,
      notificationsEnabled: true,
      notifyOnUpdatesEnabled: true,
      isHiddenFromSidebar: false,
      origin: 'user',
      isGroup: false,
      voice: {},
      createdAtMs: now,
      updatedAtMs: now,
    });
    server.db.insertAgent(makeBot('bot-admin-del', adminUser.id));
    server.db.insertAgent(makeBot('bot-alice-1', memberId));
    server.db.insertAgent(makeBot('bot-alice-2', memberId));

    // 2a. deleteAgents RPC triggers forgetOwner even if external returns 500, without failing RPC
    failBankDelete = true;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sessionToken = server.auth.pair(
      {
        deviceName: 'Test Desk',
        platform: 'desktop',
        clientDeviceId: `desk-763-${Date.now()}`,
        username: 'admin',
        password: 'password123',
      },
      server.url,
    ).token;
    const rpcRes = await fetch(`${server.url}/api/deleteAgents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${sessionToken}` },
      body: JSON.stringify({ ids: ['bot-admin-del'] }),
    });
    expect(rpcRes.status).toBe(200);
    await vi.waitFor(() =>
      expect(lifecycleCalls.some((c) => c.method === 'DELETE' && c.url.endsWith('/banks/rokbot%3Aagent%3Abot-admin-del'))).toBe(true),
    );
    await vi.waitFor(() =>
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('external forgetOwner failed') && String(c[0]).includes('status=500'))).toBe(true),
    );

    // 2b. DELETE /admin/api/users/:id cleans all owned bots AND user bank
    failBankDelete = false;
    lifecycleCalls.length = 0;
    server.kernel.memoryManager.resetBreakers();
    const delUserRes = await fetch(`${server.url}/admin/api/users/${encodeURIComponent(memberId)}`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    expect(delUserRes.status).toBe(200);
    await vi.waitFor(() => {
      const urls = lifecycleCalls.map((c) => `${c.method} ${c.url}`);
      expect(urls).toContain('DELETE https://hindsight.example.com/v1/default/banks/rokbot%3Aagent%3Abot-alice-1');
      expect(urls).toContain('DELETE https://hindsight.example.com/v1/default/banks/rokbot%3Aagent%3Abot-alice-2');
      expect(urls).toContain(`DELETE https://hindsight.example.com/v1/default/banks/rokbot%3Auser%3A${encodeURIComponent(memberId)}`);
    });
  });

  it('#764: Hindsight prefetch uses independent per-bank timeouts + Promise.allSettled, keeping fast bank hits when the other bank is slow or 500', async () => {
    const { db, admin, agent } = createTempDb();
    let userBehavior: { delayMs: number; status: number } = { delayMs: 320, status: 200 };
    let agentBehavior: { delayMs: number; status: number } = { delayMs: 25, status: 200 };

    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const isUser = url.includes('%3Auser%3A') || url.includes('user%3A');
      const cfg = isUser ? userBehavior : agentBehavior;
      if (cfg.delayMs > 0) {
        await new Promise((r) => setTimeout(r, cfg.delayMs));
      }
      if (cfg.status !== 200) {
        return new Response(JSON.stringify({ detail: 'error' }), {
          status: cfg.status,
          headers: { 'content-type': 'application/json' },
        });
      }
      return Response.json({
        results: [{ id: isUser ? 'u-hit-1' : 'a-hit-1', text: isUser ? 'User memory hit' : 'Agent memory hit' }],
      });
    }) as unknown as typeof fetch;

    db.saveMemoryConfig({
      externalProvider: {
        provider: 'hindsight',
        mode: 'recall_only',
        baseUrl: 'https://hindsight.example.com',
        allowLocalhost: false,
        prefetchEnabled: true,
        prefetchTimeoutMs: 200,
      },
    });

    const mgr = new MemoryRuntimeManager({
      db,
      getVaultPlaintexts: () => [],
      fetchImpl: mockFetch,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });

    // 1. User bank times out (>200ms), Agent bank succeeds (25ms) -> keeps Agent hits, no breaker failure
    const partialAgent = await mgr.prefetchForTurn({ agentId: agent.id, userId: admin.id, query: 'partial query 1' });
    expect(partialAgent).toContain('Agent memory hit');
    expect(partialAgent).not.toContain('User memory hit');
    expect(mgr.getBreakerStatus().find((s) => s.op === 'prefetch')).toBeUndefined();

    // 2. Agent bank times out (>200ms), User bank succeeds (25ms) -> keeps User hits, no breaker failure
    userBehavior = { delayMs: 25, status: 200 };
    agentBehavior = { delayMs: 320, status: 200 };
    const partialUser = await mgr.prefetchForTurn({ agentId: agent.id, userId: admin.id, query: 'partial query 2' });
    expect(partialUser).toContain('User memory hit');
    expect(partialUser).not.toContain('Agent memory hit');
    expect(mgr.getBreakerStatus().find((s) => s.op === 'prefetch')).toBeUndefined();

    // 3. One bank returns 500, the other succeeds -> keeps healthy hits, no breaker failure
    userBehavior = { delayMs: 10, status: 200 };
    agentBehavior = { delayMs: 10, status: 500 };
    const partialAfter500 = await mgr.prefetchForTurn({ agentId: agent.id, userId: admin.id, query: 'partial query 3' });
    expect(partialAfter500).toContain('User memory hit');
    expect(mgr.getBreakerStatus().find((s) => s.op === 'prefetch')).toBeUndefined();

    // 4. Both banks return 404 (brand-new bot) -> returns null cleanly without recording failure
    userBehavior = { delayMs: 10, status: 404 };
    agentBehavior = { delayMs: 10, status: 404 };
    const empty404 = await mgr.prefetchForTurn({ agentId: agent.id, userId: admin.id, query: 'new bot query' });
    expect(empty404).toBeNull();
    expect(mgr.getBreakerStatus().find((s) => s.op === 'prefetch')).toBeUndefined();

    // 5. Both banks time out -> returns null and records timeout (still below threshold 10)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    userBehavior = { delayMs: 320, status: 200 };
    agentBehavior = { delayMs: 320, status: 200 };
    const bothSlow = await mgr.prefetchForTurn({ agentId: agent.id, userId: admin.id, query: 'both slow' });
    expect(bothSlow).toBeNull();
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('prefetch timed out'))).toBe(true);
    expect(mgr.getBreakerStatus().find((s) => s.op === 'prefetch')?.failures).toBe(1);
    expect(mgr.getBreakerStatus().find((s) => s.op === 'prefetch')?.isOpen).toBe(false);
  });

  it('#772: Dream consolidation and incremental extraction propagate forget before retain without deleting pinned manual items', async () => {
    const { db, admin, agent } = createTempDb();
    const calls: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      calls.push({ method, url, body });
      if (method === 'DELETE') {
        return Response.json({ document_id: url.split('/').pop(), memory_units_deleted: 1 });
      }
      return Response.json({ success: true, items_count: 1 });
    }) as unknown as typeof fetch;

    db.saveMemoryConfig({
      externalProvider: {
        provider: 'hindsight',
        mode: 'recall_and_write',
        baseUrl: 'https://hindsight.example.com',
        allowLocalhost: false,
        forgetEnabled: true,
      },
    });

    const bus = new EventBus(db);
    const memoryEngine = new HybridMemoryEngine(db);
    const memoryManager = new MemoryRuntimeManager({
      db,
      bus,
      getVaultPlaintexts: () => [],
      fetchImpl: mockFetch,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });

    // Seed items for Dream consolidation
    const archiveItem = memoryEngine.upsertItem({
      scope: 'agent',
      ownerId: agent.id,
      category: 'fact',
      content: 'AR-5501 temporary note to archive during dream',
      source: 'auto_extract',
    })!;
    const pinnedItem = memoryEngine.upsertItem({
      scope: 'agent',
      ownerId: agent.id,
      category: 'fact',
      content: 'PIN-0001 protected manual rule',
      pinned: true,
      source: 'manual',
    })!;
    const oldSupersededItem = memoryEngine.upsertItem({
      scope: 'agent',
      ownerId: agent.id,
      category: 'fact',
      content: 'OLD-1001 legacy preference before dream merge',
      source: 'auto_extract',
    })!;

    let nextLlmReply = JSON.stringify({
      operations: [
        { op: 'ARCHIVE', targetId: archiveItem.id },
        { op: 'ARCHIVE', targetId: pinnedItem.id },
        {
          op: 'SUPERSEDE',
          targetId: oldSupersededItem.id,
          scope: 'agent',
          category: 'fact',
          content: 'NEW-1002 consolidated canonical preference',
        },
      ],
    });

    const ctrl = new MemoryExtractionController({
      db,
      bus,
      memoryEngine,
      memoryManager,
      streamMemoryLlmFn: async () => nextLlmReply,
      isDemoLlmMode: () => false,
      getVaultPlaintexts: () => [],
      fetchImpl: mockFetch,
    });

    // 1. Dream consolidation archives + supersedes locally and propagates forget before retain
    const dreamRes = await ctrl.runDreamConsolidation({ agentId: agent.id, force: true });
    expect(dreamRes.archived).toBe(1);
    expect(dreamRes.superseded).toBe(1);
    expect(db.getMemoryItemById(archiveItem.id)?.status).toBe('archived');
    expect(db.getMemoryItemById(pinnedItem.id)?.status).toBe('active');

    const newDreamItem = db
      .listMemoryItems({ owners: [{ scope: 'agent', ownerId: agent.id }], status: 'active' })
      .find((i) => i.content.includes('NEW-1002'));
    expect(newDreamItem).toBeDefined();

    await vi.waitFor(() => {
      expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith(`/documents/${encodeURIComponent(archiveItem.id)}`))).toBe(true);
      expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith(`/documents/${encodeURIComponent(oldSupersededItem.id)}`))).toBe(true);
      expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/memories'))).toBe(true);
    });
    expect(calls.some((c) => c.method === 'DELETE' && c.url.includes(encodeURIComponent(pinnedItem.id)))).toBe(false);

    const delOldIdx = calls.findIndex((c) => c.method === 'DELETE' && c.url.endsWith(`/documents/${encodeURIComponent(oldSupersededItem.id)}`));
    const postIdx = calls.findIndex((c) => c.method === 'POST' && c.url.endsWith('/memories'));
    expect(delOldIdx).toBeGreaterThanOrEqual(0);
    expect(postIdx).toBeGreaterThan(delOldIdx);
    const postedItems = (calls[postIdx]!.body as { items?: Array<{ document_id?: string }> } | null)?.items ?? [];
    expect(postedItems[0]?.document_id).toBe(newDreamItem!.id);

    // 2. Incremental extraction also propagates ARCHIVE + SUPERSEDE with forget before retain
    calls.length = 0;
    const extArchiveItem = memoryEngine.upsertItem({
      scope: 'agent',
      ownerId: agent.id,
      category: 'fact',
      content: 'EXT-ARC-1 stale note',
      source: 'auto_extract',
    })!;
    const extOldItem = memoryEngine.upsertItem({
      scope: 'agent',
      ownerId: agent.id,
      category: 'fact',
      content: 'EXT-OLD-1 old fact',
      source: 'auto_extract',
    })!;
    db.appendTranscriptEntry(agent.id, {
      kind: 'message',
      role: 'user',
      content: 'Please update our saved deployment note with the latest cluster details.',
    } as never);
    db.appendTranscriptEntry(agent.id, {
      kind: 'message',
      role: 'assistant',
      content: 'Understood, I will keep the updated note.',
    } as never);
    nextLlmReply = JSON.stringify({
      operations: [
        { op: 'ARCHIVE', targetId: extArchiveItem.id },
        {
          op: 'SUPERSEDE',
          targetId: extOldItem.id,
          scope: 'agent',
          category: 'fact',
          content: 'EXT-NEW-2 updated deployment note',
        },
      ],
    });

    const extRes = await ctrl.extractIncrementalForAgent(agent.id, { force: true });
    expect(extRes.ok).toBe(true);
    expect(extRes.archived).toBe(1);
    expect(extRes.superseded).toBe(1);

    await vi.waitFor(() => {
      expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith(`/documents/${encodeURIComponent(extArchiveItem.id)}`))).toBe(true);
      expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith(`/documents/${encodeURIComponent(extOldItem.id)}`))).toBe(true);
      expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/memories'))).toBe(true);
    });
    const extDelOldIdx = calls.findIndex((c) => c.method === 'DELETE' && c.url.endsWith(`/documents/${encodeURIComponent(extOldItem.id)}`));
    const extPostIdx = calls.findIndex((c) => c.method === 'POST' && c.url.endsWith('/memories'));
    expect(extPostIdx).toBeGreaterThan(extDelOldIdx);
    void admin;
  });

  it('#770: Hindsight disables enable_observations once per bank (idempotent, non-blocking), deduplicates observation vs world hits, and renders Admin UI tip', async () => {
    const configPatches: Array<{ url: string; body: Record<string, unknown> }> = [];
    let failConfigPatch = true;

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith('/config') && method === 'PATCH') {
        configPatches.push({ url, body });
        if (failConfigPatch) {
          return new Response('config endpoint error', { status: 500 });
        }
        return Response.json({ ok: true });
      }
      if (url.endsWith('/memories/recall')) {
        return Response.json({
          results: [
            {
              id: 'obs-1',
              fact_type: 'observation',
              document_id: null,
              text: '用户的 macOS 用户路径为 /Users/jambo。',
              score: 0.95,
            },
            {
              id: 'world-1',
              fact_type: 'world',
              document_id: 'mem-1',
              text: '用户的 macOS 用户路径为 /Users/jambo；其下载目录中放有项目资源 | Where: macOS | Involving: user',
              score: 0.91,
            },
            {
              id: 'obs-2',
              fact_type: 'observation',
              document_id: null,
              text: '下载目录中的 temp 目录由用户自行决定处理，不代为整理。',
              score: 0.89,
            },
            {
              id: 'world-2',
              fact_type: 'world',
              document_id: 'mem-2',
              text: '用户要求下载目录中的 nabu-flash 保持不动，temp 目录由用户自行决定处理 | Where: 下载目录',
              score: 0.86,
            },
            {
              id: 'world-3',
              fact_type: 'experience',
              document_id: 'mem-3',
              text: 'RokBot 退票手续费每张 23 元',
              score: 0.82,
            },
          ],
        });
      }
      return Response.json({ success: true });
    }) as unknown as typeof fetch;

    const cfg = ExternalMemoryProviderConfigSchema.parse({
      provider: 'hindsight',
      mode: 'recall_and_write',
      baseUrl: 'https://hindsight.example.com',
      namespace: 'rokbot',
      allowLocalhost: false,
    });
    const lookupPublic = async () => [{ address: '93.184.216.34', family: 4 }];
    const adapter = createExternalMemoryProvider(cfg, 'hs-key', { fetchImpl: mockFetch, lookupFn: lookupPublic })!;

    // 1. Failing PATCH /config must NOT block retain() or recall()
    const retainRes = await adapter.retain({
      userId: 'u1',
      agentId: 'a1',
      scope: 'agent',
      items: [{ id: 'mem-1', content: 'Remember path', category: 'fact' }],
    });
    expect(retainRes.ok).toBe(true);
    await vi.waitFor(() => expect(configPatches).toHaveLength(1));
    expect(configPatches[0]!).toEqual({
      url: 'https://hindsight.example.com/v1/default/banks/rokbot%3Aagent%3Aa1/config',
      body: { updates: { enable_observations: false } },
    });

    // 2. Previous PATCH failed (500), so next recall retries PATCH once; once 200 OK, subsequent calls do NOT re-PATCH
    failConfigPatch = false;
    const hits = await adapter.recall({
      userId: 'u1',
      agentId: 'a1',
      scope: 'agent',
      query: 'macOS',
      limit: 3,
    });
    await vi.waitFor(() => expect(configPatches).toHaveLength(2));
    // All 3 distinct facts fit inside limit=3 because observations were deduplicated against world hits
    expect(hits.map((h) => h.id)).toEqual(['world-1', 'world-2', 'world-3']);

    // Even creating a fresh adapter instance with the same fetchImpl reuses the per-fetch configured bank cache
    const adapter2 = createExternalMemoryProvider(cfg, 'hs-key', { fetchImpl: mockFetch, lookupFn: lookupPublic })!;
    await adapter2.recall({ userId: 'u1', agentId: 'a1', scope: 'agent', query: 'macOS', limit: 3 });
    await adapter2.retain({
      userId: 'u1',
      agentId: 'a1',
      scope: 'agent',
      items: [{ id: 'mem-2', content: 'Another note', category: 'fact' }],
    });
    expect(configPatches).toHaveLength(2);

    // 3. Direct dedupeHindsightHits handles document_id-only (missing fact_type) and keeps distinct items
    const docIdDeduped = dedupeHindsightHits(
      [
        { id: 'o1', document_id: null, text: 'User prefers dark mode in VS Code.' },
        { id: 'w1', document_id: 'mem-dark', text: 'User prefers dark mode in VS Code | Where: editor' },
        { id: 'w2', document_id: 'mem-coffee', text: 'User drinks black coffee every morning' },
      ],
      'hindsight',
      5,
    );
    expect(docIdDeduped.map((h) => h.id)).toEqual(['w1', 'w2']);

    // 4. Admin UI shows Hindsight tip
    expect(ADMIN_UI_CAP_WEBHOOKS_MEMORY_JS).toContain('memExtHindsightTip');
    expect(ADMIN_UI_CAP_WEBHOOKS_MEMORY_JS).toContain('enable_observations');
  });

  it('#771: retainTimeoutMs defaults to 60000 (up to 120000), retain uses retainTimeoutMs while recall uses timeoutMs, and timeout logs sanitized warning', async () => {
    const parsedDefault = ExternalMemoryProviderConfigSchema.parse({});
    expect(parsedDefault.timeoutMs).toBe(15000);
    expect(parsedDefault.retainTimeoutMs).toBe(60000);

    // 1. combinedSignal supports > 30000ms (up to 120000ms)
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    combinedSignal(60_000);
    expect(timeoutSpy).toHaveBeenLastCalledWith(60_000);
    combinedSignal(150_000);
    expect(timeoutSpy).toHaveBeenLastCalledWith(120_000);

    // 2. HindsightAdapter.retain uses retainTimeoutMs while recall uses timeoutMs
    const okFetch = vi.fn(async () => Response.json({ success: true, results: [] })) as unknown as typeof fetch;
    const cfg = ExternalMemoryProviderConfigSchema.parse({
      provider: 'hindsight',
      mode: 'recall_and_write',
      baseUrl: 'https://hindsight.example.com',
      timeoutMs: 11_000,
      retainTimeoutMs: 75_000,
      allowLocalhost: false,
    });
    const lookupPublic = async () => [{ address: '93.184.216.34', family: 4 }];
    const adapter = createExternalMemoryProvider(cfg, 'hs-key', { fetchImpl: okFetch, lookupFn: lookupPublic })!;

    timeoutSpy.mockClear();
    await adapter.recall({ userId: 'u1', agentId: 'a1', scope: 'agent', query: 'q', limit: 3 });
    expect(timeoutSpy).toHaveBeenCalledWith(11_000);

    timeoutSpy.mockClear();
    await adapter.retain({
      userId: 'u1',
      agentId: 'a1',
      scope: 'agent',
      items: [{ id: 'mem-r1', content: 'Long LLM extraction item', category: 'fact' }],
    });
    expect(timeoutSpy).toHaveBeenCalledWith(75_000);

    // testConnection notes read-only recall probe
    const testRes = await adapter.testConnection();
    expect(testRes.ok).toBe(true);
    expect(testRes.detail).toContain('read-only recall probe');

    // 3. retainBestEffort logs sanitized warning when retain throws TimeoutError
    timeoutSpy.mockRestore();
    const { db, admin, agent } = createTempDb();
    db.saveMemoryConfig({
      externalProvider: {
        provider: 'hindsight',
        mode: 'recall_and_write',
        baseUrl: 'https://hindsight.example.com',
        allowLocalhost: false,
        retainTimeoutMs: 5000,
      },
    });
    const timeoutFetch = vi.fn(async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }) as unknown as typeof fetch;
    const mgr = new MemoryRuntimeManager({
      db,
      getVaultPlaintexts: () => [],
      fetchImpl: timeoutFetch,
      lookupFn: lookupPublic,
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await mgr.retainBestEffort({
      agentId: agent.id,
      userId: admin.id,
      scope: 'agent',
      items: [{ id: 'mem-t1', content: 'super-secret-retained-text', category: 'fact' }],
    });
    expect(warnSpy).toHaveBeenCalled();
    const warnLine = warnSpy.mock.calls.map((c) => String(c[0])).find((w) => w.includes('external retain failed'));
    expect(warnLine).toBeDefined();
    expect(warnLine).toContain('provider=hindsight');
    expect(warnLine).toContain('error=TimeoutError');
    expect(warnLine).not.toContain('super-secret-retained-text');

    // 4. Admin /memory/config validates & persists retainTimeoutMs, and Admin UI renders memExtRetainTimeout
    const { server, adminHeaders } = await bootTestServer();
    const putBad = await fetch(`${server.url}/admin/api/memory/config`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ externalProvider: { retainTimeoutMs: null } }),
    });
    expect(putBad.status).toBe(400);

    const putOk = await fetch(`${server.url}/admin/api/memory/config`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        externalProvider: {
          provider: 'hindsight',
          timeoutMs: 15000,
          retainTimeoutMs: 90000,
        },
      }),
    });
    expect(putOk.status).toBe(200);
    const saved = (await putOk.json()) as { config: { externalProvider: { retainTimeoutMs: number; timeoutMs: number } } };
    expect(saved.config.externalProvider.retainTimeoutMs).toBe(90000);
    expect(saved.config.externalProvider.timeoutMs).toBe(15000);
    expect(ADMIN_UI_CAP_WEBHOOKS_MEMORY_JS).toContain('memExtRetainTimeout');
    expect(ADMIN_UI_CAP_WEBHOOKS_MEMORY_JS).toContain('retainTimeoutMs');
  });

  it('#783: propagateForget retries transient 503 and ECONNRESET with backoff and keeps breaker closed on recovery', async () => {
    const { db, admin, agent } = createTempDb();
    db.saveMemoryConfig({
      externalProvider: {
        provider: 'hindsight',
        mode: 'recall_and_write',
        baseUrl: 'https://hindsight.example.com',
        allowLocalhost: false,
        forgetEnabled: true,
      },
    });

    let deleteCalls = 0;
    const mockFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'DELETE') {
        deleteCalls += 1;
        if (deleteCalls === 1) {
          return new Response(JSON.stringify({ detail: 'temporarily unavailable' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (deleteCalls === 2) {
          throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        }
        return Response.json({ document_id: 'mem-transient', memory_units_deleted: 1 });
      }
      return Response.json({ results: [] });
    }) as unknown as typeof fetch;

    const mgr = new MemoryRuntimeManager({
      db,
      getVaultPlaintexts: () => [],
      fetchImpl: mockFetch,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      forgetRetryDelaysMs: [1, 2],
    });

    await mgr.propagateForget({
      agentId: agent.id,
      userId: admin.id,
      scope: 'agent',
      itemId: 'mem-transient',
      content: 'transient secret zombie text',
    });

    expect(deleteCalls).toBe(3);
    expect(mgr.getPendingForgetCount()).toBe(0);
    expect(mgr.getBreakerStatus().find((s) => s.op === 'forget')).toBeUndefined();
  });

  it('#783: persistent 503 records one breaker strike, queues durably, suppresses zombie recall/prefetch, and replays on next forget success', async () => {
    const { db, admin, agent } = createTempDb();
    db.saveMemoryConfig({
      externalProvider: {
        provider: 'hindsight',
        mode: 'recall_and_write',
        baseUrl: 'https://hindsight.example.com',
        allowLocalhost: false,
        forgetEnabled: true,
        prefetchEnabled: true,
      },
    });

    let deleteStatus = 503;
    const deletedUrls: string[] = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method === 'DELETE') {
        deletedUrls.push(url);
        if (deleteStatus >= 400) {
          return new Response(JSON.stringify({ detail: 'upstream down' }), {
            status: deleteStatus,
            headers: { 'content-type': 'application/json' },
          });
        }
        return Response.json({ document_id: 'ok', memory_units_deleted: 1 });
      }
      if (url.endsWith('/memories/recall')) {
        return Response.json({
          results: [
            { id: 'unit-1', document_id: 'mem-zp-1', text: 'Paraphrased zombie probe entry', fact_type: 'world' },
            { id: 'unit-2', text: 'Zombie probe exact content', fact_type: 'world' },
            { id: 'unit-3', text: 'Healthy item', fact_type: 'world' },
          ],
        });
      }
      return Response.json({});
    }) as unknown as typeof fetch;

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mgr = new MemoryRuntimeManager({
      db,
      getVaultPlaintexts: () => [],
      fetchImpl: mockFetch,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      forgetRetryDelaysMs: [1, 2],
      pendingForgetReplayBaseDelayMs: 60_000,
    });

    await mgr.propagateForget({
      agentId: agent.id,
      userId: admin.id,
      scope: 'agent',
      itemId: 'mem-zp-1',
      content: 'Zombie probe exact content',
    });

    expect(deletedUrls).toHaveLength(3);
    expect(mgr.getPendingForgetCount()).toBe(1);
    const forgetBreaker = mgr.getBreakerStatus().find((s) => s.op === 'forget');
    expect(forgetBreaker?.failures).toBe(1);
    expect(forgetBreaker?.isOpen).toBe(false);
    for (const call of warnSpy.mock.calls) {
      expect(String(call[0])).not.toContain('Zombie probe exact content');
    }

    // Both recall and prefetch suppress paraphrased document_id and exact content zombie hits
    const hits = await mgr.recall({
      scope: 'agent',
      agentId: agent.id,
      userId: admin.id,
      query: 'zombie',
    });
    expect(hits.map((h) => h.content)).toEqual(['Healthy item']);

    const pref = await mgr.prefetchForTurn({
      agentId: agent.id,
      userId: admin.id,
      query: 'zombie query',
    });
    expect(pref).toContain('Healthy item');
    expect(pref).not.toContain('Paraphrased zombie probe entry');
    expect(pref).not.toContain('Zombie probe exact content');

    // Once DELETE recovers, next successful propagateForget immediately replays queued mem-zp-1
    deletedUrls.length = 0;
    deleteStatus = 200;
    await mgr.propagateForget({
      agentId: agent.id,
      userId: admin.id,
      scope: 'agent',
      itemId: 'mem-other',
      content: 'Other item',
    });

    expect(deletedUrls.some((u) => u.endsWith('/documents/mem-other'))).toBe(true);
    expect(deletedUrls.some((u) => u.endsWith('/documents/mem-zp-1'))).toBe(true);
    expect(mgr.getPendingForgetCount()).toBe(0);
  });

  it('#783: open #forget breaker warns and persists pending forget across baseUrl change and host restart', async () => {
    const { db, admin, agent } = createTempDb();
    db.saveMemoryConfig({
      externalProvider: {
        provider: 'hindsight',
        mode: 'recall_and_write',
        baseUrl: 'https://proxy.example.com',
        allowLocalhost: false,
        forgetEnabled: true,
      },
    });

    const calls: Array<{ url: string; method: string }> = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      if (url.startsWith('https://proxy.example.com')) {
        return new Response(JSON.stringify({ detail: 'proxy 503' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      return Response.json({ document_id: 'mem-after-restart', memory_units_deleted: 1 });
    }) as unknown as typeof fetch;

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mgr1 = new MemoryRuntimeManager({
      db,
      getVaultPlaintexts: () => [],
      fetchImpl: mockFetch,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      forgetRetryDelaysMs: [],
      pendingForgetReplayBaseDelayMs: 60_000,
    });

    // Trip #forget breaker (threshold = 3)
    for (let i = 0; i < 3; i++) {
      await mgr1.propagateForget({
        agentId: agent.id,
        userId: admin.id,
        scope: 'agent',
        itemId: `mem-trip-${i}`,
        content: `trip-secret-${i}`,
      });
    }
    expect(mgr1.getBreakerStatus().find((s) => s.op === 'forget')?.isOpen).toBe(true);

    // Next forget while breaker is open must NOT call fetch, must warn without content, and must persist
    calls.length = 0;
    warnSpy.mockClear();
    await mgr1.propagateForget({
      agentId: agent.id,
      userId: admin.id,
      scope: 'agent',
      itemId: 'mem-after-restart',
      content: 'do-not-log-breaker-content',
    });
    expect(calls).toHaveLength(0);
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('circuit breaker open') && String(c[0]).includes('queued=true'))).toBe(true);
    for (const c of warnSpy.mock.calls) {
      expect(String(c[0])).not.toContain('do-not-log-breaker-content');
    }

    // Switching baseUrl resets breaker and backoff, and a brand-new manager drains via MemoryLifecycleScheduler
    db.saveMemoryConfig({
      externalProvider: {
        provider: 'hindsight',
        mode: 'recall_and_write',
        baseUrl: 'https://real-hindsight.example.com',
        allowLocalhost: false,
        forgetEnabled: true,
      },
    });

    const mgr2 = new MemoryRuntimeManager({
      db,
      getVaultPlaintexts: () => [],
      fetchImpl: mockFetch,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      forgetRetryDelaysMs: [],
    });
    expect(mgr2.getPendingForgetCount()).toBe(4);

    const prevEnv = process.env.ROKBOT_MEMORY_SCHEDULER;
    delete process.env.ROKBOT_MEMORY_SCHEDULER;
    const bus = new EventBus(db);
    const ctrl = new MemoryExtractionController({
      db,
      bus,
      memoryEngine: new HybridMemoryEngine(db),
      memoryManager: mgr2,
      getVaultPlaintexts: () => [],
      fetchImpl: mockFetch,
      streamMemoryLlmFn: async () => '{}',
      isDemoLlmMode: () => false,
    });
    const scheduler = new MemoryLifecycleScheduler(ctrl, mgr2);
    try {
      scheduler.start(60_000);
      await vi.waitFor(() => {
        expect(mgr2.getPendingForgetCount()).toBe(0);
      });
    } finally {
      scheduler.stop();
      if (prevEnv === undefined) delete process.env.ROKBOT_MEMORY_SCHEDULER;
      else process.env.ROKBOT_MEMORY_SCHEDULER = prevEnv;
    }
    expect(calls.some((c) => c.method === 'DELETE' && c.url.startsWith('https://real-hindsight.example.com') && c.url.endsWith('/documents/mem-after-restart'))).toBe(true);
  });

  it('#783: enforces dead-letter max attempts, skips retry/queue on 405, and propagates Mem0 DELETE 503', async () => {
    const { db, admin, agent } = createTempDb();
    db.saveMemoryConfig({
      externalProvider: {
        provider: 'hindsight',
        mode: 'recall_and_write',
        baseUrl: 'https://hindsight.example.com',
        allowLocalhost: false,
        forgetEnabled: true,
      },
    });

    let deleteStatus = 405;
    let deleteCalls = 0;
    const mockFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'DELETE') {
        deleteCalls += 1;
        return new Response(JSON.stringify({ detail: 'error' }), {
          status: deleteStatus,
          headers: { 'content-type': 'application/json' },
        });
      }
      return Response.json({});
    }) as unknown as typeof fetch;

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mgr = new MemoryRuntimeManager({
      db,
      getVaultPlaintexts: () => [],
      fetchImpl: mockFetch,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      forgetRetryDelaysMs: [1, 2],
      pendingForgetMaxAttempts: 2,
      pendingForgetReplayBaseDelayMs: 0,
    });

    // 405 permanent client failure: 1 attempt, not queued
    await mgr.propagateForget({
      agentId: agent.id,
      userId: admin.id,
      scope: 'agent',
      itemId: 'mem-405',
      content: 'perm-secret-content',
    });
    expect(deleteCalls).toBe(1);
    expect(mgr.getPendingForgetCount()).toBe(0);

    // 503 dead-letters after 2 replay attempts with sanitized warning
    deleteStatus = 503;
    deleteCalls = 0;
    warnSpy.mockClear();
    await mgr.propagateForget({
      agentId: agent.id,
      userId: admin.id,
      scope: 'agent',
      itemId: 'mem-dlq',
      content: 'dlq-secret-content',
    });
    expect(mgr.getPendingForgetCount()).toBe(1);

    const drain1 = await mgr.flushPendingForgets({ ignoreBackoff: true });
    expect(drain1).toMatchObject({ attempted: 1, succeeded: 0, failed: 1, deadLettered: 0 });
    expect(mgr.getPendingForgetCount()).toBe(1);

    // Reset breaker manually so the second replay runs (3 failures opened it right after drain1)
    mgr.resetBreakers();
    const drain2 = await mgr.flushPendingForgets({ ignoreBackoff: true });
    expect(drain2).toMatchObject({ attempted: 1, succeeded: 0, failed: 0, deadLettered: 1 });
    expect(mgr.getPendingForgetCount()).toBe(0);
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('dead-lettered after 2 attempts'))).toBe(true);
    for (const c of warnSpy.mock.calls) {
      expect(String(c[0])).not.toContain('dlq-secret-content');
      expect(String(c[0])).not.toContain('perm-secret-content');
    }

    // Mem0 forget() must surface HTTP 503 on DELETE instead of returning { ok: true }
    const mem0Fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'DELETE') {
        return new Response(JSON.stringify({ detail: 'mem0 unavailable' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      return Response.json([]);
    }) as unknown as typeof fetch;

    const mem0 = createExternalMemoryProvider(
      ExternalMemoryProviderConfigSchema.parse({
        provider: 'mem0',
        mode: 'recall_and_write',
        baseUrl: 'https://mem0.example.com',
        allowLocalhost: false,
      }),
      'test-key',
      {
        fetchImpl: mem0Fetch,
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      },
    )!;
    const mem0Res = await mem0.forget!({
      userId: 'u1',
      agentId: 'a1',
      scope: 'agent',
      itemId: 'remote-mem-123',
    });
    expect(mem0Res).toMatchObject({ ok: false, deleted: 0, statusCode: 503 });
  });
});
