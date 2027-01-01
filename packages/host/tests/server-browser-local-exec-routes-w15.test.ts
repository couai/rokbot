import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { HostHttpClient } from '@rokbot/protocol';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { LinkPreviewService } from '../src/server/link-preview.js';
import { LocalExecBridge } from '../src/server/local-exec.js';
import { deleteAgents, setAgentAvatarBytes } from '../src/server/rpc/agents.js';
import { resizeBoxViewport } from '../src/server/rpc/box.js';
import {
  cleanAllowedHosts,
  hostMatchesAllowed,
  isPrivateOrLoopbackHost,
  syncSharedBrowserOnHost,
} from '../src/server/shared-browser-sync.js';
import { buildZipBuffer } from '../src/util/zip.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function startFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w15-'));
  const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
  server.auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });
  await server.start(false);
  const adminPair = server.auth.pair(
    { deviceName: 'AdminDesk', platform: 'desktop', clientDeviceId: 'adm-1', username: 'admin', password: 'admin-password-123' },
    server.url,
  );
  const memberUser = server.auth.createUser({
    username: 'member1',
    displayName: 'Member One',
    password: 'member-password-123',
    role: 'member',
  });
  const memberPair = server.auth.pair(
    { deviceName: 'MemberDesk', platform: 'desktop', clientDeviceId: 'mem-1', username: 'member1', password: 'member-password-123' },
    server.url,
  );
  const adminClient = new HostHttpClient({ baseUrl: server.url, token: adminPair.token });
  const memberClient = new HostHttpClient({ baseUrl: server.url, token: memberPair.token });

  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return { dir, server, adminPair, adminClient, memberUser, memberPair, memberClient };
}

function makeFakeSseRes(opts: { throwOnExecWrite?: boolean; writableEnded?: boolean; destroyed?: boolean } = {}) {
  const ee = new EventEmitter();
  const written: string[] = [];
  let ended = Boolean(opts.writableEnded);
  let destroyed = Boolean(opts.destroyed);
  const fake = Object.assign(ee, {
    writeHead: vi.fn(),
    write: vi.fn((chunk: string) => {
      if (opts.throwOnExecWrite && chunk.includes('event: exec')) {
        throw new Error('EPIPE simulated');
      }
      written.push(chunk);
      return true;
    }),
    end: vi.fn(() => {
      ended = true;
    }),
    markDestroyed() {
      destroyed = true;
    },
    markEnded() {
      ended = true;
    },
    written,
  });
  Object.defineProperties(fake, {
    writableEnded: { get: () => ended, enumerable: true },
    destroyed: { get: () => destroyed, enumerable: true },
  });
  return fake as unknown as ServerResponse & {
    written: string[];
    markDestroyed: () => void;
    markEnded: () => void;
    end: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
  };
}

describe('W15 Server, Browser, LocalExec & Routes Hardening', () => {
  /* ---------------------- 1. Shared Browser Sync P0 ---------------------- */
  it('blocks SSRF/private/loopback/link-local/CGNAT/ULA IPv4 & IPv6 hosts in shared-browser-sync', () => {
    const blocked = [
      '169.254.169.254',
      '169.254.0.1',
      '127.0.0.1',
      '127.0.0.2',
      '0.0.0.0',
      '100.64.0.1',
      '100.127.255.254',
      '::1',
      '[::1]',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      '[fe80::1%eth0]',
      'localhost',
      'sub.localhost',
      'printer.local',
      'metadata.google.internal',
    ];
    for (const host of blocked) {
      expect(isPrivateOrLoopbackHost(host), `expected ${host} blocked`).toBe(true);
      expect(() => cleanAllowedHosts([host])).toThrow();
      expect(hostMatchesAllowed(host, [host])).toBe(false);
    }

    expect(isPrivateOrLoopbackHost('github.com')).toBe(false);
    expect(cleanAllowedHosts(['https://api.github.com/path'])).toEqual(['api.github.com']);
    expect(hostMatchesAllowed('gist.github.com', ['github.com'])).toBe(true);
  });

  it('isolates Host CDP per-user/per-agent and never lets members/default callers attach to global env or 9222 CDP', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-sb-iso-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const cdpHits: string[] = [];
    const httpSrv = http.createServer((req, res) => {
      if (req.url === '/json/version') {
        const addr = httpSrv.address() as { port: number };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/browser/global` }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ server: httpSrv, path: '/devtools/browser/global' });
    wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as { id: number; method: string };
        cdpHits.push(msg.method);
        if (msg.method === 'Storage.getCookies') {
          ws.send(
            JSON.stringify({
              id: msg.id,
              result: {
                cookies: [{ name: 'ADMIN_SECRET', value: 'leaked', domain: '.example.com', path: '/', secure: true }],
              },
            }),
          );
        } else {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        }
      });
    });
    await new Promise<void>((r) => httpSrv.listen(0, '127.0.0.1', () => r()));
    const globalPort = (httpSrv.address() as { port: number }).port;
    const prevEnv = process.env.ROKBOT_SHARED_BROWSER_CDP_PORT;
    process.env.ROKBOT_SHARED_BROWSER_CDP_PORT = String(globalPort);

    cleanups.push(async () => {
      if (prevEnv === undefined) delete process.env.ROKBOT_SHARED_BROWSER_CDP_PORT;
      else process.env.ROKBOT_SHARED_BROWSER_CDP_PORT = prevEnv;
      wss.close();
      await new Promise<void>((r) => httpSrv.close(() => r()));
    });

    // Member/default caller MUST NOT touch global CDP port from env
    const memberExport = await syncSharedBrowserOnHost({
      action: 'export',
      hostDataDir: tmpDir,
      agentId: 'bot-mem',
      ownerUserId: 'user-member',
      ownerRole: 'member',
      allowedHosts: ['example.com'],
      guiAvailable: false,
      allowAutoLaunch: false,
    });
    expect(memberExport.mode).toBe('host-store');
    expect(memberExport.cookies).toEqual([]);
    expect(cdpHits).toHaveLength(0);

    // Default caller (no ownerRole, as from routes/local/agents.ts) also stays isolated
    const defaultImport = await syncSharedBrowserOnHost({
      action: 'import',
      hostDataDir: tmpDir,
      agentId: 'bot-mem',
      ownerUserId: 'user-member',
      allowedHosts: ['example.com'],
      cookies: [{ name: 'MEM', value: 'v1', domain: '.example.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }],
      storage: [],
      guiAvailable: false,
      allowAutoLaunch: false,
    });
    expect(defaultImport.mode).toBe('host-store');
    expect(defaultImport.cdpSynced).toBe(false);
    expect(cdpHits).toHaveLength(0);

    // Stale PID in user's own cdp-port.json must not connect to recycled port
    const sbSubdirs = fs.readdirSync(path.join(tmpDir, 'shared-browser'));
    expect(sbSubdirs).toHaveLength(1);
    fs.writeFileSync(
      path.join(tmpDir, 'shared-browser', sbSubdirs[0]!, 'cdp-port.json'),
      JSON.stringify({ port: globalPort, pid: 9999999, ownerUserId: 'user-member', agentId: 'bot-mem' }),
    );
    const staleExport = await syncSharedBrowserOnHost({
      action: 'export',
      hostDataDir: tmpDir,
      agentId: 'bot-mem',
      ownerUserId: 'user-member',
      allowedHosts: ['example.com'],
      guiAvailable: false,
      allowAutoLaunch: false,
    });
    expect(staleExport.mode).toBe('host-store');
    expect(cdpHits).toHaveLength(0);

    // Explicit admin opt-in still works if configured
    const adminExport = await syncSharedBrowserOnHost({
      action: 'export',
      hostDataDir: tmpDir,
      agentId: 'main',
      ownerUserId: 'user-admin',
      ownerRole: 'admin',
      allowGlobalCdp: true,
      allowedHosts: ['example.com'],
      guiAvailable: false,
      allowAutoLaunch: false,
    });
    expect(adminExport.mode).toBe('host-cdp');
    expect(adminExport.cookies?.some((c) => c.name === 'ADMIN_SECRET')).toBe(true);
  });

  /* ---------------------- 2. LocalExecBridge P1 ---------------------- */
  it('handles LocalExecBridge stream lifecycle, write errors, nodeId cap, and LRU/stale eviction', async () => {
    const bridge = new LocalExecBridge({ maxNodes: 3, staleTtlMs: 1000 });
    cleanups.push(() => bridge.closeAll());

    // Cap nodeId length
    const longId = 'n'.repeat(300);
    const reg = bridge.registerCapabilities('u1', null, { nodeId: longId, label: 'Long Node' });
    expect(reg.nodeId.length).toBe(128);

    // res.on('error') cleans up stream and marks node disconnected
    const errRes = makeFakeSseRes();
    bridge.subscribeStream(errRes, 'u1', longId);
    expect(bridge.listNodes('u1').find((n) => n.nodeId === reg.nodeId)?.connected).toBe(true);
    errRes.emit('error', new Error('socket reset'));
    expect(bridge.listNodes('u1').find((n) => n.nodeId === reg.nodeId)?.connected).toBe(false);

    // Destroyed or ended stream detected before dispatchExec
    const destroyedRes = makeFakeSseRes();
    bridge.subscribeStream(destroyedRes, 'u1', 'dead-node');
    destroyedRes.markDestroyed();
    await expect(bridge.dispatchExec({ userId: 'u1', nodeId: 'dead-node', command: 'echo 1' })).rejects.toThrow(/offline/i);
    expect(bridge.listNodes('u1').find((n) => n.nodeId === 'dead-node')?.connected).toBe(false);

    const endedRes = makeFakeSseRes();
    bridge.subscribeStream(endedRes, 'u1', 'ended-node');
    endedRes.markEnded();
    await expect(bridge.dispatchExec({ userId: 'u1', nodeId: 'ended-node', command: 'echo 1b' })).rejects.toThrow(/offline/i);
    expect(bridge.listNodes('u1').find((n) => n.nodeId === 'ended-node')?.connected).toBe(false);

    // Synchronous res.write failure cleans up pending & timer and resolves { ok: false }
    const failWriteRes = makeFakeSseRes({ throwOnExecWrite: true });
    bridge.subscribeStream(failWriteRes, 'u1', 'flaky-node');
    const failExec = await bridge.dispatchExec({ userId: 'u1', nodeId: 'flaky-node', command: 'echo 2', timeoutMs: 10_000 });
    expect(failExec.ok).toBe(false);
    expect(String(failExec.error)).toContain('stream write failed');
    expect((bridge as unknown as { pending: Map<string, unknown> }).pending.size).toBe(0);
    expect(bridge.listNodes('u1').find((n) => n.nodeId === 'flaky-node')?.connected).toBe(false);

    // LRU eviction bounds this.nodes to maxNodes=3
    bridge.registerCapabilities('u2', null, { nodeId: 'a' });
    bridge.registerCapabilities('u2', null, { nodeId: 'b' });
    bridge.registerCapabilities('u2', null, { nodeId: 'c' });
    // Touch 'a' so 'b' becomes LRU
    bridge.registerCapabilities('u2', null, { nodeId: 'a' });
    bridge.registerCapabilities('u2', null, { nodeId: 'd' });
    const u2Nodes = bridge.listNodes('u2').map((n) => n.nodeId);
    expect(u2Nodes).toHaveLength(3);
    expect(u2Nodes).toEqual(expect.arrayContaining(['a', 'c', 'd']));
    expect(u2Nodes).not.toContain('b');
  });

  /* ---------------------- 3. LinkPreviewService P1 ---------------------- */
  it('returns null on invalid gzip/deflate decompression and handles cache eviction bursts + ENOENT', async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-lp-w15-'));
    let mode: 'bad-gzip' | 'good-html' = 'bad-gzip';
    const srv = http.createServer((req, res) => {
      if (mode === 'bad-gzip') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'gzip' });
        // Invalid gzip bytes containing HTML-like text that must NOT be parsed as HTML fallback
        res.end(Buffer.from('not-gzip<html><title>Leak</title></html>'));
        return;
      }
      const html = `<html><head><title>Page ${req.url}</title></head><body>ok</body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'gzip' });
      res.end(zlib.gzipSync(Buffer.from(html)));
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;

    cleanups.push(async () => {
      await new Promise<void>((r) => srv.close(() => r()));
      fs.rmSync(cacheDir, { recursive: true, force: true });
    });

    const svc = new LinkPreviewService(cacheDir, {
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    // Patch singlePinnedRequest to talk to local test server port while keeping decompression & cache paths real
    const svcAny = svc as unknown as {
      fetchSafeResource: (
        u: URL,
        opts: { maxBytes: number; accept: string; deadlineMs: number },
      ) => Promise<{ finalUrl: URL; statusCode: number; contentType: string; contentEncoding: string; body: Buffer } | null>;
    };
    svcAny.fetchSafeResource = async (u) => {
      const resp = await fetch(`http://127.0.0.1:${port}${u.pathname}${u.search}`);
      // Use node http directly so node fetch doesn't auto-decompress gzip
      void resp;
      return await new Promise((resolve) => {
        http.get(`http://127.0.0.1:${port}${u.pathname}${u.search}`, (r) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () =>
            resolve({
              finalUrl: u,
              statusCode: r.statusCode ?? 200,
              contentType: String(r.headers['content-type'] ?? ''),
              contentEncoding: String(r.headers['content-encoding'] ?? ''),
              body: Buffer.concat(chunks),
            }),
          );
        });
      });
    };

    // 1. Corrupt gzip must return preview: null
    const badRes = await svc.unfurl({ url: 'https://example.com/corrupt', userId: 'u1' });
    expect(badRes.preview).toBeNull();

    // 2. Pre-populate >64 cache files + concurrent bursts & ENOENT race
    mode = 'good-html';
    const now = Date.now();
    for (let i = 0; i < 66; i++) {
      const fp = path.join(cacheDir, `pre-${i}.json`);
      fs.writeFileSync(fp, JSON.stringify({ expiresAt: now + 60_000, preview: { title: `p${i}` } }));
    }
    const burst = await Promise.all([
      svc.unfurl({ url: 'https://example.com/a1', userId: 'u1' }),
      svc.unfurl({ url: 'https://example.com/a2', userId: 'u1' }),
      svc.unfurl({ url: 'https://example.com/a3', userId: 'u1' }),
    ]);
    expect(burst.every((r) => r.preview !== null)).toBe(true);
    const remaining = fs.readdirSync(cacheDir).filter((f) => f.endsWith('.json'));
    expect(remaining.length).toBeLessThanOrEqual(64);
  });

  /* ---------------------- 4. Transactional Imports & SQL Pagination P1 ---------------------- */
  it('enforces import bounds and rolls back /local/share/import & /local/templates/import atomically on DB error', async () => {
    const { server, adminPair } = await startFixture();

    // Share import bounds: >100 skills rejected with 400
    const tooManySkillsZip = buildZipBuffer([
      { name: 'bot.json', data: '{"name":"TooManySkills"}' },
      ...Array.from({ length: 101 }, (_, i) => ({ name: `skills/s${i}.md`, data: 'content' })),
    ]);
    const boundShareRes = await fetch(`${server.url}/local/share/import`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminPair.token}`, 'Content-Type': 'application/zip' },
      body: tooManySkillsZip,
    });
    expect(boundShareRes.status).toBe(400);

    // Template import bounds: >100 skills rejected with 400
    const boundTplRes = await fetch(`${server.url}/local/templates/import`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminPair.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        template: {
          name: 'TooManyTpl',
          skills: Array.from({ length: 101 }, (_, i) => ({ name: `s${i}`, content: 'x' })),
        },
      }),
    });
    expect(boundTplRes.status).toBe(400);

    // Atomic rollback test via SQLite BEFORE INSERT trigger on skills
    server.db.db.exec(`
      CREATE TRIGGER test_abort_skill_insert BEFORE INSERT ON skills
      WHEN NEW.name = 'FAIL_TX'
      BEGIN
        SELECT RAISE(ABORT, 'simulated skill insert failure');
      END;
    `);
    const agentsBefore = server.db.listAgentRecordsForUser(adminPair.user.id, 'admin').length;

    const failShareZip = buildZipBuffer([
      { name: 'bot.json', data: '{"name":"RollbackShareBot"}' },
      { name: 'skills/ok.md', data: 'ok skill' },
      { name: 'skills/FAIL_TX.md', data: 'boom' },
    ]);
    const failShareRes = await fetch(`${server.url}/local/share/import`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminPair.token}`, 'Content-Type': 'application/zip' },
      body: failShareZip,
    });
    expect(failShareRes.status).toBeGreaterThanOrEqual(400);
    expect(server.db.listAgentRecordsForUser(adminPair.user.id, 'admin').length).toBe(agentsBefore);
    expect(server.db.db.prepare("SELECT COUNT(*) AS cnt FROM skills WHERE name = 'ok'").get()).toEqual({ cnt: 0 });

    const failTplRes = await fetch(`${server.url}/local/templates/import`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminPair.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        template: {
          name: 'RollbackTplBot',
          skills: [
            { name: 'ok_tpl', content: 'ok' },
            { name: 'FAIL_TX', content: 'boom' },
          ],
        },
      }),
    });
    expect(failTplRes.status).toBeGreaterThanOrEqual(400);
    expect(server.db.listAgentRecordsForUser(adminPair.user.id, 'admin').length).toBe(agentsBefore);
    expect(server.db.db.prepare("SELECT COUNT(*) AS cnt FROM skills WHERE name = 'ok_tpl'").get()).toEqual({ cnt: 0 });

    server.db.db.exec('DROP TRIGGER IF EXISTS test_abort_skill_insert;');
  });

  it('paginates /local/library/links, /local/library/pages, /local/library, and /local/threads via SQL', async () => {
    const { server, adminClient } = await startFixture();

    // Seed links & pages with distinct timestamps
    const baseTs = Date.now() - 100_000;
    for (let i = 0; i < 5; i++) {
      server.db.db
        .prepare(
          `INSERT INTO library_links (id, agent_id, user_id, url, title, description, hostname, site_name, created_at_ms)
           VALUES (?, 'main', ?, ?, ?, '', 'example.com', 'Example', ?)`,
        )
        .run(`lnk-${i}`, server.db.getAgentRecord('main')!.ownerUserId, `https://example.com/${i}`, `Link ${i}`, baseTs + i * 1000);
      server.db.db
        .prepare(
          `INSERT INTO library_pages (id, agent_id, user_id, slug, title, content, is_public, created_at_ms, updated_at_ms)
           VALUES (?, 'main', ?, ?, ?, 'body', 0, ?, ?)`,
        )
        .run(`pg-${i}`, server.db.getAgentRecord('main')!.ownerUserId, `slug-${i}`, `Page ${i}`, baseTs + i * 1000, baseTs + i * 1000);
    }

    // Links pagination (limit=2)
    const l1 = await adminClient.listLibraryLinks({ agentId: 'main', limit: 2 });
    expect(l1.links).toHaveLength(2);
    expect(l1.links.map((l) => l.id)).toEqual(['lnk-4', 'lnk-3']);
    expect(l1.nextCursor).toBe('2');
    const l2 = await adminClient.listLibraryLinks({ agentId: 'main', limit: 2, cursor: l1.nextCursor! });
    expect(l2.links.map((l) => l.id)).toEqual(['lnk-2', 'lnk-1']);
    expect(l2.nextCursor).toBe('4');
    const l3 = await adminClient.listLibraryLinks({ agentId: 'main', limit: 2, cursor: l2.nextCursor! });
    expect(l3.links.map((l) => l.id)).toEqual(['lnk-0']);
    expect(l3.nextCursor).toBeNull();

    // Pages pagination (limit=3)
    const p1 = await adminClient.listLibraryPages({ agentId: 'main', limit: 3 });
    expect(p1.pages).toHaveLength(3);
    expect(p1.nextCursor).toBe('3');
    const p2 = await adminClient.listLibraryPages({ agentId: 'main', limit: 3, cursor: p1.nextCursor! });
    expect(p2.pages).toHaveLength(2);
    expect(p2.nextCursor).toBeNull();

    // Unified library: counts, kind filter, q search (including % escaping), pinned sort, cursor pagination
    await adminClient.request('POST', '/local/library/pins', {
      body: { agentId: 'main', targetKind: 'link', targetId: 'lnk-0', pinned: true, title: 'Link 0' },
    });
    const uPinned = await adminClient.listUnifiedLibrary({ agentId: 'main', sort: 'pinned', limit: 2 });
    expect(uPinned.counts.link).toBe(5);
    expect(uPinned.counts.page).toBe(5);
    expect(uPinned.counts.all).toBe(10);
    expect(uPinned.items[0]!.id).toBe('lnk-0');
    expect(uPinned.items[0]!.pinned).toBe(true);
    expect(uPinned.nextCursor).toBe('2');

    const uEscaped = await adminClient.listUnifiedLibrary({ agentId: 'main', q: '%' });
    expect(uEscaped.items).toHaveLength(0);

    // Threads SQL grouping + pagination
    server.db.appendTranscriptEntry('main', { id: 'root-1', kind: 'message', role: 'user', content: 'Thread root one', timestampMs: baseTs + 100 });
    server.db.appendTranscriptEntry('main', { id: 'rep-1a', kind: 'message', role: 'assistant', content: 'Reply 1a', replyTo: 'root-1', timestampMs: baseTs + 200 });
    server.db.appendTranscriptEntry('main', { id: 'rep-1b', kind: 'message', role: 'user', content: 'Reply 1b', replyTo: 'root-1', timestampMs: baseTs + 300 });
    server.db.appendTranscriptEntry('main', { id: 'root-2', kind: 'message', role: 'user', content: 'Thread root two', timestampMs: baseTs + 400 });
    server.db.appendTranscriptEntry('main', { id: 'rep-2a', kind: 'message', role: 'assistant', content: 'Reply 2a', replyTo: 'root-2', timestampMs: baseTs + 500 });

    const t1 = (await adminClient.request('GET', '/local/threads?agentId=main&limit=1')) as {
      ok: boolean;
      threads: Array<{ rootEntryId: string; replyCount: number; rootPreview: string }>;
      nextCursor: string | null;
    };
    expect(t1.ok).toBe(true);
    expect(t1.threads).toHaveLength(1);
    expect(t1.threads[0]).toMatchObject({ rootEntryId: 'root-2', replyCount: 1, rootPreview: 'Thread root two' });
    expect(t1.nextCursor).toBe('1');
    const t2 = (await adminClient.request('GET', `/local/threads?agentId=main&limit=1&cursor=${t1.nextCursor}`)) as typeof t1;
    expect(t2.threads[0]).toMatchObject({ rootEntryId: 'root-1', replyCount: 2, rootPreview: 'Thread root one' });
    expect(t2.nextCursor).toBeNull();
  });

  /* ---------------------- 5. RPC Hardening P2 ---------------------- */
  it('hardens deleteAgents owner scoping, setAgentAvatarBytes magic bytes, and resizeBoxViewport finite/rounded dims', async () => {
    const { server, adminPair, memberPair, memberClient } = await startFixture();

    // Create a member-owned bot
    const created = (await memberClient.request('POST', '/api/createAgent', { body: { name: 'MemberBot' } })) as {
      agent: { id: string };
    };
    const memBotId = created.agent.id;

    // setAgentAvatarBytes: rejects invalid bytes & SVG data URI; accepts PNG, JPEG, GIF, WebP
    const rpcCall = (method: string, args: Record<string, unknown>, authCtx = { user: memberPair.user, device: null, via: 'bearer' as const, hasAdminStepUp: false }) =>
      ({
        deps: {
          db: server.db,
          auth: server.auth,
          bus: server.bus,
          kernel: server.kernel,
          boxManager: server.boxManager,
        },
        method,
        args,
        auth: authCtx,
        slim: false,
      }) as never;

    await expect(
      setAgentAvatarBytes(rpcCall('setAgentAvatarBytes', { id: memBotId, pngBase64: Buffer.from('<svg></svg>').toString('base64') })),
    ).rejects.toThrow(/PNG, JPEG, WebP, or GIF/);

    await expect(
      setAgentAvatarBytes(
        rpcCall('setAgentAvatarBytes', {
          id: memBotId,
          pngBase64: `data:image/svg+xml;base64,${Buffer.from('<svg></svg>').toString('base64')}`,
        }),
      ),
    ).rejects.toThrow(/unsupported image data URI/);

    const validHeaders = [
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]), // PNG
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]), // JPEG
      Buffer.from('GIF89a\x01\x00\x01\x00', 'ascii'), // GIF
      Buffer.concat([Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'ascii')]), // WebP
    ];
    for (const hdr of validHeaders) {
      const res = (await setAgentAvatarBytes(
        rpcCall('setAgentAvatarBytes', { id: memBotId, pngBase64: hdr.toString('base64') }),
      )) as {
        avatarVersion: number;
      };
      expect(res.avatarVersion).toBeGreaterThan(1);
    }

    // deleteAgents: publishes agent-deleted to agent's actual ownerUserId and scoped snapshot
    const busPubSpy = vi.spyOn(server.bus, 'publish');
    const snapSpy = vi.spyOn(server.bus, 'publishAgentsSnapshot');
    const delRes = deleteAgents(rpcCall('deleteAgents', { ids: [memBotId] })) as { ok: boolean; deletedIds: string[] };
    expect(delRes.deletedIds).toEqual([memBotId]);
    expect(busPubSpy).toHaveBeenCalledWith('agent-deleted', { id: memBotId }, { ownerUserId: memberPair.user.id });
    expect(snapSpy).toHaveBeenCalledWith(memberPair.user.id);
    expect(snapSpy).not.toHaveBeenCalledWith(undefined);

    // resizeBoxViewport: rejects non-finite and rounds fractional width/height
    const adminAuth = { user: adminPair.user, device: null, via: 'bearer' as const, hasAdminStepUp: true };
    await expect(
      resizeBoxViewport({
        deps: { db: server.db, auth: server.auth, bus: server.bus, kernel: server.kernel, boxManager: server.boxManager },
        method: 'resizeBoxViewport',
        args: { id: 'main', width: Number.NaN, height: 800 },
        auth: adminAuth,
        slim: false,
      } as never),
    ).rejects.toThrow(/number|finite/i);

    const rounded = (await resizeBoxViewport({
      deps: { db: server.db, auth: server.auth, bus: server.bus, kernel: server.kernel, boxManager: server.boxManager },
      method: 'resizeBoxViewport',
      args: { id: 'main', width: 1280.6, height: 799.4 },
      auth: adminAuth,
      slim: false,
    } as never)) as { width: number; height: number };
    expect(rounded.width).toBe(1281);
    expect(rounded.height).toBe(799);
  });
});
