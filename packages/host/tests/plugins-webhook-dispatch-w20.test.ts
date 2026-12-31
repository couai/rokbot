import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { createAgyRuntimeContext } from '../src/plugins/agy-remote.js';
import { PluginEngine } from '../src/plugins/engine.js';
import { HostDatabase } from '../src/storage/db.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function setupDbAndEngine() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w20-plugin-'));
  const db = new HostDatabase(dir);
  const bus = new EventBus(db);
  const engine = new PluginEngine(db, { bus });
  const now = Date.now();

  db.insertUser({
    id: 'admin-1',
    username: 'admin1',
    displayName: 'Admin 1',
    role: 'admin',
    passwordHash: 'hash',
    avatarDataUrl: null,
    createdAtMs: now,
    updatedAtMs: now,
  });
  db.insertUser({
    id: 'member-1',
    username: 'member1',
    displayName: 'Member 1',
    role: 'member',
    passwordHash: 'hash',
    avatarDataUrl: null,
    createdAtMs: now,
    updatedAtMs: now,
  });
  db.insertAgent({
    id: 'main',
    ownerUserId: 'admin-1',
    name: 'Main Bot',
    title: 'Main Bot',
    description: '',
    instructions: '',
    role: 'assistant',
    avatarPath: null,
    avatarVersion: 1,
    avatarShape: 'circle',
    avatarColor: 'blue',
    avatarStyle: 'orb',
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

  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return { db, bus, engine };
}

describe('Plugin webhook SSRF pinning, 3xx rejection, and 64 KiB response cap', () => {
  it('pins resolved DNS IP on native fetch to block TOCTOU rebinding and rejects 3xx redirects', async () => {
    const { engine } = setupDbAndEngine();
    const received: Array<{ url: string; host: string | undefined; body: string }> = [];
    const redirectHits: string[] = [];
    const secretHits: string[] = [];

    const srv = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = Buffer.concat(chunks).toString('utf8');
      const reqUrl = req.url ?? '/';
      if (reqUrl === '/redirect-302') {
        redirectHits.push(reqUrl);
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
      received.push({ url: reqUrl, host: req.headers.host, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));

    engine.installPlugin({ pluginId: 'webhook-automator', config: { allowLocalhost: true } });

    // First lookup resolves to 127.0.0.1; a second lookup would return metadata IP 169.254.169.254.
    // DNS pinning ensures the socket connects to the validated IP without a second DNS lookup.
    let lookupCalls = 0;
    vi.spyOn(dns, 'lookup').mockImplementation((async () => {
      lookupCalls += 1;
      return lookupCalls === 1
        ? [{ address: '127.0.0.1', family: 4 }]
        : [{ address: '169.254.169.254', family: 4 }];
    }) as typeof dns.lookup);

    const okRes = await engine.executeTool('main', 'admin-1', 'plugin_fire_webhook', {
      url: `http://pinned.example.test:${port}/hook`,
      event: 'deploy.done',
      payload: { sha: 'abc123' },
    });
    expect(okRes.isError).toBe(false);
    expect((okRes.output as { ok: boolean; statusCode?: number }).ok).toBe(true);
    expect((okRes.output as { statusCode?: number }).statusCode).toBe(200);
    expect(lookupCalls).toBe(1);
    expect(received).toHaveLength(1);
    expect(received[0]?.host).toBe(`pinned.example.test:${port}`);

    // Native pinned fetch must reject 302 redirects without following or retrying
    vi.restoreAllMocks();
    vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as never);
    const redirRes = await engine.executeTool('main', 'admin-1', 'plugin_fire_webhook', {
      url: `http://pinned.example.test:${port}/redirect-302`,
      event: 'deploy.done',
    });
    expect(redirRes.isError).toBe(true);
    expect((redirRes.output as { ok: boolean; error?: string }).ok).toBe(false);
    expect((redirRes.output as { error?: string }).error).toMatch(/redirect/i);
    expect(redirectHits).toHaveLength(1);
    expect(secretHits).toHaveLength(0);
  });

  it('blocks DNS rebinding before fetch and enforces redirect: error + 3xx rejection on custom fetchImpl', async () => {
    const { engine } = setupDbAndEngine();
    engine.installPlugin({ pluginId: 'webhook-automator', config: { allowLocalhost: true } });

    const blockedFetch = vi.fn(async () => new Response('ok', { status: 200 }));
    engine.setFetchImpl(blockedFetch as unknown as FetchLike);
    vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '169.254.169.254', family: 4 }] as never);

    const rebindRes = await engine.executeTool('main', 'admin-1', 'plugin_fire_webhook', {
      url: 'https://rebind.example.test/hook',
      event: 'ssrf.check',
    });
    expect(rebindRes.isError).toBe(true);
    expect((rebindRes.output as { error?: string }).error).toMatch(/SSRF/i);
    expect(blockedFetch).not.toHaveBeenCalled();

    // Custom mock fetchImpl returning 307 must still receive redirect: 'error' and be rejected cleanly
    vi.restoreAllMocks();
    vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    const seenInits: RequestInit[] = [];
    const mockRedirFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      if (init) seenInits.push(init);
      return new Response('', {
        status: 307,
        headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
      });
    });
    engine.setFetchImpl(mockRedirFetch as unknown as FetchLike);

    const mockRedirRes = await engine.executeTool('main', 'admin-1', 'plugin_fire_webhook', {
      url: 'https://hooks.example.test/redirect',
      event: 'redir.check',
    });
    expect(mockRedirRes.isError).toBe(true);
    expect((mockRedirRes.output as { ok: boolean; error?: string }).ok).toBe(false);
    expect((mockRedirRes.output as { error?: string }).error).toMatch(/unexpected redirect \(HTTP 307\)/i);
    expect(mockRedirFetch).toHaveBeenCalledTimes(1);
    expect(seenInits[0]?.redirect).toBe('error');
  });

  it('caps webhook response reading at 64 KiB and cancels oversized streams cleanly', async () => {
    const { engine } = setupDbAndEngine();
    engine.installPlugin({ pluginId: 'webhook-automator', config: { allowLocalhost: true } });

    vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);

    let pulledChunks = 0;
    let streamCancelled = false;
    const chunkSize = 16 * 1024;
    const totalChunks = 32; // 512 KiB total if uncancelled

    const largeMockFetch = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (pulledChunks >= totalChunks) {
              controller.close();
              return;
            }
            const fillChar = pulledChunks === 0 ? 65 : 66; // 'A' for first chunk, 'B' thereafter
            pulledChunks += 1;
            controller.enqueue(new Uint8Array(chunkSize).fill(fillChar));
          },
          cancel() {
            streamCancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/plain' } });
    });
    engine.setFetchImpl(largeMockFetch as unknown as FetchLike);

    const res = await engine.executeTool('main', 'admin-1', 'plugin_fire_webhook', {
      url: 'https://hooks.example.test/huge',
      event: 'huge.response',
    });
    expect(res.isError).toBe(false);
    const out = res.output as { ok: boolean; statusCode?: number; responsePreview?: string };
    expect(out.ok).toBe(true);
    expect(out.statusCode).toBe(200);
    expect(out.responsePreview).toBe('A'.repeat(500));
    expect(streamCancelled).toBe(true);
    // 64 KiB cap stops right after the 5th chunk (80 KiB > 64 KiB) without reading remaining 512 KiB
    expect(pulledChunks).toBeLessThanOrEqual(6);
  });
});

describe('dispatchTool callerRole propagation for plugin_agy_remote_* tools', () => {
  it('propagates callerRole to caffeinate, list_machines, list_ports, and handoff', async () => {
    const { engine } = setupDbAndEngine();
    let caffEnabled = false;
    let healthHits = 0;

    const mockAgy = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (u.pathname === '/__agy_health') {
        healthHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            hubOnline: true,
            hubPid: 4242,
            runningCount: 1,
            caffeinate: { enabled: caffEnabled, pid: caffEnabled ? 999 : null, since: caffEnabled ? 1000 : null },
            version: 'test-v1',
          }),
        );
        return;
      }
      if (u.pathname === '/__agy_caffeinate') {
        if (req.method === 'POST') {
          const chunks: Buffer[] = [];
          req.on('data', (c: Buffer) => chunks.push(c));
          req.on('end', () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { enabled?: boolean };
            caffEnabled = Boolean(body.enabled);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ enabled: caffEnabled, pid: caffEnabled ? 999 : null, since: caffEnabled ? 1000 : null }));
          });
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ enabled: caffEnabled, pid: caffEnabled ? 999 : null, since: caffEnabled ? 1000 : null }));
        return;
      }
      if (u.pathname === '/__agy_lan/ports') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ports: [
              { port: 3000, host: '127.0.0.1', command: 'node', label: 'demo-web', detail: 'vite', url: '/__lan/127.0.0.1:3000/' },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    await new Promise<void>((resolve) => mockAgy.listen(0, '127.0.0.1', resolve));
    const port = (mockAgy.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => mockAgy.close(() => resolve())));

    engine.attachAgyRuntime(createAgyRuntimeContext());
    engine.installPlugin({ pluginId: 'agy-remote', config: { upstreamUrl: `http://127.0.0.1:${port}` } });

    // 1. plugin_agy_remote_caffeinate: admin succeeds, member is blocked
    const caffAdmin = await engine.executeTool('main', 'admin-1', 'plugin_agy_remote_caffeinate', { enabled: true });
    expect(caffAdmin.isError).toBe(false);
    expect((caffAdmin.output as { ok: boolean; enabled: boolean }).ok).toBe(true);
    expect((caffAdmin.output as { enabled: boolean }).enabled).toBe(true);

    const caffMember = await engine.executeTool('main', 'member-1', 'plugin_agy_remote_caffeinate', { enabled: false });
    expect(caffMember.isError).toBe(true);
    expect(caffEnabled).toBe(true);

    // 2. plugin_agy_remote_list_machines: admin resolves upstreamUrl (online=true), member cannot
    const machinesAdmin = await engine.executeTool('main', 'admin-1', 'plugin_agy_remote_list_machines', {});
    expect(machinesAdmin.isError).toBeFalsy();
    expect((machinesAdmin.output as { ok: boolean }).ok).toBe(true);

    const machinesMember = await engine.executeTool('main', 'member-1', 'plugin_agy_remote_list_machines', {});
    expect((machinesMember.output as { ok: boolean }).ok).toBe(false);

    // 3. plugin_agy_remote_list_ports: admin discovers LAN ports, member is blocked
    const portsAdmin = await engine.executeTool('main', 'admin-1', 'plugin_agy_remote_list_ports', {});
    expect(portsAdmin.isError).toBe(false);
    const portsOut = portsAdmin.output as { ok: boolean; ports: Array<{ proxiedUrl: string }> };
    expect(portsOut.ok).toBe(true);
    expect(portsOut.ports).toHaveLength(1);
    expect(portsOut.ports[0]?.proxiedUrl).toBe('/plugins/agy-remote/__lan/127.0.0.1:3000/');

    const portsMember = await engine.executeTool('main', 'member-1', 'plugin_agy_remote_list_ports', {});
    expect(portsMember.isError).toBe(true);

    // 4. plugin_agy_remote_handoff: admin resolves upstreamUrl and queries /__agy_health; member does not
    const hitsBeforeAdminHandoff = healthHits;
    const handoffAdmin = await engine.executeTool('main', 'admin-1', 'plugin_agy_remote_handoff', {
      prompt: 'Check build',
      conversationId: 'conv-1',
    });
    expect(handoffAdmin.isError).toBeFalsy();
    expect((handoffAdmin.output as { ok: boolean; deepLink: string }).deepLink).toBe(
      'rokbot://plugins/agy-remote?c=conv-1',
    );
    expect(healthHits).toBeGreaterThan(hitsBeforeAdminHandoff);

    const hitsBeforeMemberHandoff = healthHits;
    await engine.executeTool('main', 'member-1', 'plugin_agy_remote_handoff', {
      prompt: 'Check build',
    });
    expect(healthHits).toBe(hitsBeforeMemberHandoff);
  });
});
