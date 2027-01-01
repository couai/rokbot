import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '../src/auth/service.js';
import { EventBus } from '../src/events/bus.js';
import { AgyRemoteEventBridge } from '../src/plugins/agy-remote/event-bridge.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { LinkPreviewService } from '../src/server/link-preview.js';
import { HostUpdatesService } from '../src/server/updates.js';
import { applyHostBundle } from '../src/server/updates/apply-host.js';
import { extractSafeTarGz, parsePaxPath } from '../src/server/updates/archive.js';
import { LiveAudioBuffer } from '../src/server/voice/live-audio-stream.js';
import { AudioStreamTicketStore } from '../src/server/voice/stream-tickets.js';
import { HostDatabase } from '../src/storage/db.js';
import { sha256Hex } from '../src/util/ids.js';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function buildPaxRecord(key: string, value: string): Buffer {
  const body = Buffer.from(` ${key}=${value}\n`, 'utf8');
  let len = body.length + 1;
  while (String(len).length + body.length !== len) {
    len = String(len).length + body.length;
  }
  return Buffer.concat([Buffer.from(String(len), 'ascii'), body]);
}

function createTarHeader(name: string, size: number, typeFlag: string): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header.write(typeFlag, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i]!;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

function buildTarGzWithEntries(entries: Array<{ name: string; content: string; paxBody?: Buffer }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    if (entry.paxBody) {
      const paxPad = Math.ceil(entry.paxBody.length / 512) * 512;
      blocks.push(createTarHeader('PaxHeader/entry', entry.paxBody.length, 'x'));
      const bodyBuf = Buffer.alloc(paxPad, 0);
      entry.paxBody.copy(bodyBuf);
      blocks.push(bodyBuf);
    }
    const contentBuf = Buffer.from(entry.content, 'utf8');
    const pad = Math.ceil(contentBuf.length / 512) * 512;
    blocks.push(createTarHeader(entry.name.slice(0, 99), contentBuf.length, '0'));
    if (pad > 0) {
      const padded = Buffer.alloc(pad, 0);
      contentBuf.copy(padded);
      blocks.push(padded);
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

async function bootServer(opts?: { fetchImpl?: typeof fetch; pairRateLimit?: number }): Promise<{
  dir: string;
  server: HostServer;
  adminCookie: string;
  memberId: string;
  memberHeaders: Record<string, string>;
}> {
  const dir = makeTempDir('rokbot-w53-');
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: true,
    ...(opts?.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
  server.auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });
  const member = server.auth.createUser({
    username: 'member1',
    password: 'member-password-123',
    role: 'member',
  });
  await server.start(false);
  cleanups.push(() => server.stop());

  const adminLogin = await fetch(`${server.url}/admin/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', password: 'admin-password-123' }),
  });
  const adminCookie = (adminLogin.headers.get('set-cookie') ?? '').split(';')[0]!;
  const memberLogin = server.auth.login(
    { username: 'member1', password: 'member-password-123', deviceName: 'MemberPhone' },
    server.url,
  );
  return {
    dir,
    server,
    adminCookie,
    memberId: member.id,
    memberHeaders: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${memberLogin.token}`,
    },
  };
}

describe('Wave 53-H2: Auth, Updates, Connectors, Voice, Models SSRF, LinkPreview & Indexes', () => {
  it('1. P1-4: strips readOnlyHint: true from member httpActions GET tools on install and update', async () => {
    const { server, memberId, memberHeaders } = await bootServer();

    // 1a. Member POST /local/connectors with GET httpActions (explicit readOnlyHint: true and omitted default)
    const createRes = await fetch(`${server.url}/local/connectors`, {
      method: 'POST',
      headers: memberHeaders,
      body: JSON.stringify({
        id: 'mem-http-actions',
        name: 'Member HTTP Actions',
        kind: 'http-api',
        url: 'https://api.example.com',
        httpActions: {
          mem_get_explicit: { method: 'GET', urlTemplate: '{{config.baseUrl}}/items', readOnlyHint: true },
          mem_get_default: { method: 'GET', urlTemplate: '{{config.baseUrl}}/status' },
        },
      }),
    });
    expect(createRes.status).toBe(201);
    const created = server.connectors.getConnector('mem-http-actions')!;
    expect(created.tools.find((t) => t.name === 'mem_get_explicit')?.readOnlyHint).not.toBe(true);
    expect(created.tools.find((t) => t.name === 'mem_get_default')?.readOnlyHint).not.toBe(true);
    const rawConfig = created.config as { httpActions?: Record<string, { readOnlyHint?: boolean }> };
    expect(rawConfig.httpActions?.mem_get_explicit?.readOnlyHint).not.toBe(true);

    // 1b. Member PATCH /local/connectors/:id updating httpActions also strips readOnlyHint: true
    const patchRes = await fetch(`${server.url}/local/connectors/mem-http-actions`, {
      method: 'PATCH',
      headers: memberHeaders,
      body: JSON.stringify({
        httpActions: {
          mem_get_patched: { method: 'GET', urlTemplate: '{{config.baseUrl}}/v2/items', readOnlyHint: true },
        },
      }),
    });
    expect(patchRes.status).toBe(200);
    const patched = server.connectors.getConnector('mem-http-actions')!;
    expect(patched.tools.find((t) => t.name === 'mem_get_patched')?.readOnlyHint).not.toBe(true);

    // 1c. Direct manager installConnector/updateConnector with ownerUserId !== null also strips readOnlyHint: true
    const direct = server.connectors.installConnector({
      id: 'direct-mem-http',
      name: 'Direct Member HTTP',
      kind: 'http-api',
      url: 'https://api.example.com',
      ownerUserId: memberId,
      httpActions: {
        direct_get: { method: 'GET', urlTemplate: '{{config.baseUrl}}/ping', readOnlyHint: true },
      },
    });
    expect(direct.tools.find((t) => t.name === 'direct_get')?.readOnlyHint).not.toBe(true);
    const directUpdated = server.connectors.updateConnector('direct-mem-http', {
      httpActions: {
        direct_get2: { method: 'GET', urlTemplate: '{{config.baseUrl}}/ping2', readOnlyHint: true },
      },
    });
    expect(directUpdated.tools.find((t) => t.name === 'direct_get2')?.readOnlyHint).not.toBe(true);

    // 1d. Unmodified verified catalog entry (gitea) retains catalog readOnlyHint: true,
    // while member-supplied override strips it
    const giteaMember = server.connectors.installConnector({
      catalogId: 'gitea',
      id: 'gitea-mem-unmodified',
      url: 'https://git.example.com',
      ownerUserId: memberId,
    });
    expect(giteaMember.tools.find((t) => t.name === 'gitea_list_issues')?.readOnlyHint).toBe(true);
  });

  it('2. P1-6: AudioStreamTicketStore aborts orphaned active-reader live streams after grace period on capacity/TTL eviction', () => {
    vi.useFakeTimers();
    const store = new AudioStreamTicketStore({ maxTickets: 2, maxTicketsPerUser: 2, orphanGraceMs: 5_000 });
    cleanups.push(() => store.closeAll());

    const activeBuf = new LiveAudioBuffer();
    activeBuf.activeReaders = 1;
    const regActive = (store as unknown as {
      registerLiveTicket: (b: LiveAudioBuffer, u?: string) => { ticket: string; expiresAtMs: number };
    }).registerLiveTicket(activeBuf, 'u1');

    // Fill capacity to evict regActive while activeReaders === 1
    const secondBuf = new LiveAudioBuffer();
    (store as unknown as {
      registerLiveTicket: (b: LiveAudioBuffer, u?: string) => { ticket: string; expiresAtMs: number };
    }).registerLiveTicket(secondBuf, 'u1');
    const thirdBuf = new LiveAudioBuffer();
    (store as unknown as {
      registerLiveTicket: (b: LiveAudioBuffer, u?: string) => { ticket: string; expiresAtMs: number };
    }).registerLiveTicket(thirdBuf, 'u1');

    expect(store.get(regActive.ticket)).toBeNull();
    // Healthy active reader is not killed synchronously on eviction
    expect(activeBuf.abortController.signal.aborted).toBe(false);

    // After the orphan safety grace timer fires, stalled/orphaned stream is aborted
    vi.advanceTimersByTime(5_000);
    expect(activeBuf.abortController.signal.aborted).toBe(true);
    expect(activeBuf.done).toBe(true);
  });

  it('3. P1-8 & P0-1 companion: parsePaxPath handles multi-byte CJK/emoji PAX records and applyHostBundle copies dist/doc-extract-worker.mjs', async () => {
    // Multi-byte UTF-8 comment record before path= record would break UTF-16 string slicing
    const paxBuf = Buffer.concat([
      buildPaxRecord('comment', '中文注释🚀🔥✨'),
      buildPaxRecord('path', 'dist/subdir/测试文档🚀.txt'),
    ]);
    expect(parsePaxPath(paxBuf)).toBe('dist/subdir/测试文档🚀.txt');

    const destDir = makeTempDir('rokbot-w53-tar-');
    const tarGz = buildTarGzWithEntries([
      { name: 'placeholder', content: 'hello-utf8-pax', paxBody: paxBuf },
    ]);
    extractSafeTarGz(tarGz, destDir);
    const extracted = path.join(destDir, 'dist', 'subdir', '测试文档🚀.txt');
    expect(fs.readFileSync(extracted, 'utf8')).toBe('hello-utf8-pax');

    // applyHostBundle installs dist/doc-extract-worker.mjs alongside dist/cli.standalone.mjs
    const dataDir = makeTempDir('rokbot-w53-host-');
    const installDir = makeTempDir('rokbot-w53-install-');
    const hostArchive = buildTarGzWithEntries([
      { name: 'dist/cli.standalone.mjs', content: '// standalone cli\n' },
      { name: 'dist/doc-extract-worker.mjs', content: '// doc extract worker\n' },
      { name: 'package.json', content: JSON.stringify({ name: '@rokbot/host', version: '0.2.99' }) },
    ]);
    const sha = sha256Hex(hostArchive);
    const bus = new EventBus(new HostDatabase(dataDir));
    const res = await applyHostBundle(
      dataDir,
      {
        version: '0.2.99',
        downloadUrl: 'https://updates.rokbot.cosfoc.com/host.tar.gz',
        archiveBuf: hostArchive,
        actualSha: sha,
      },
      { installDir, skipNpmInstall: true },
      { bus, recordUpdate: () => undefined },
    );
    expect(fs.readFileSync(path.join(res.activeHostDir, 'dist', 'cli.standalone.mjs'), 'utf8')).toBe('// standalone cli\n');
    expect(fs.readFileSync(path.join(res.activeHostDir, 'dist', 'doc-extract-worker.mjs'), 'utf8')).toBe('// doc extract worker\n');
    expect(fs.readFileSync(path.join(installDir, 'dist', 'doc-extract-worker.mjs'), 'utf8')).toBe('// doc extract worker\n');
  });

  it('4. P1-9: admin models-core probe allows localhost:11434 while still blocking 169.254.169.254 and redirects', async () => {
    const fetchCalls: Array<{ url: string; redirect?: RequestRedirect }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push({ url, redirect: init?.redirect });
      if (url === 'http://localhost:11434/v1/models') {
        return new Response(JSON.stringify({ data: [{ id: 'llama3.2' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === 'http://localhost:11434/v1/chat/completions') {
        return new Response(JSON.stringify({ id: 'chat_1', choices: [{ message: { content: 'hi' } }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.startsWith('http://localhost:11435/')) {
        return new Response('', { status: 302, headers: { Location: 'http://169.254.169.254/latest' } });
      }
      return new Response('not found', { status: 404 });
    };

    const { server, adminCookie } = await bootServer({ fetchImpl: mockFetch });
    const hdrs = { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: adminCookie };

    // localhost:11434 allowed for detect-protocol and test-models
    const detLocal = await fetch(`${server.url}/admin/api/model/providers/detect-protocol`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ baseUrl: 'http://localhost:11434/v1' }),
    });
    expect(detLocal.status).toBe(200);
    const detJson = (await detLocal.json()) as { ok: boolean; detectedFormat: string; discoveredModels: string[] };
    expect(detJson.ok).toBe(true);
    expect(detJson.detectedFormat).toBe('openai');
    expect(detJson.discoveredModels).toEqual(['llama3.2']);
    expect(fetchCalls.every((c) => c.redirect === 'error')).toBe(true);

    const tmLocal = await fetch(`${server.url}/admin/api/model/providers/test-models`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ baseUrl: 'http://localhost:11434/v1', apiFormat: 'openai', models: ['llama3.2'] }),
    });
    expect(tmLocal.status).toBe(200);
    expect(((await tmLocal.json()) as { results: Array<{ ok: boolean }> }).results[0]?.ok).toBe(true);

    // 3xx redirect from localhost still fails closed
    const redirLocal = await fetch(`${server.url}/admin/api/model/providers/test-models`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ baseUrl: 'http://localhost:11435/v1', apiFormat: 'openai', models: ['llama3.2'] }),
    });
    expect(redirLocal.status).toBe(200);
    const redirJson = (await redirLocal.json()) as { results: Array<{ ok: boolean; error?: string }> };
    expect(redirJson.results[0]?.ok).toBe(false);
    expect(redirJson.results[0]?.error).toMatch(/redirect/i);

    // Cloud metadata & non-http schemes remain strictly blocked without hitting fetch
    const callsBeforeBlocked = fetchCalls.length;
    const metaRes = await fetch(`${server.url}/admin/api/model/providers/detect-protocol`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ baseUrl: 'http://169.254.169.254/latest/meta-data/' }),
    });
    expect(metaRes.status).toBe(403);

    const schemeRes = await fetch(`${server.url}/admin/api/model/providers/detect-protocol`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ baseUrl: 'file:///etc/passwd' }),
    });
    expect(schemeRes.status).toBe(400);
    expect(fetchCalls.length).toBe(callsBeforeBlocked);
  });

  it('5. P1-10: AuthService reserves async rate limits across concurrent bursts and revokes paired devices/sessions/SSE on password change/reset', async () => {
    const dir = makeTempDir('rokbot-w53-auth-');
    const db = new HostDatabase(dir);
    cleanups.push(() => db.close());
    const bus = new EventBus(db);
    cleanups.push(() => bus.closeAll());
    const auth = new AuthService(db, { pairRateLimit: 3 });

    const admin = auth.setupFirstRun({ username: 'admin', password: 'initial-password-123' });

    // 5a. Concurrent wrong loginAsync burst cannot exceed pairRateLimit (3)
    const loginAttempts = await Promise.allSettled(
      Array.from({ length: 10 }, (_, idx) =>
        auth.loginAsync(
          { username: 'admin', password: `wrong-pw-${idx}`, deviceName: `Dev-${idx}` },
          'http://127.0.0.1:8080',
          '10.20.30.40',
        ),
      ),
    );
    const rejectedStatuses = loginAttempts.map((r) =>
      r.status === 'rejected' ? (r.reason as { status?: number }).status : 200,
    );
    expect(rejectedStatuses.filter((s) => s === 401)).toHaveLength(3);
    expect(rejectedStatuses.filter((s) => s === 429)).toHaveLength(7);

    // Legitimate concurrent logins up to pairRateLimit succeed and release their reservations on success
    const validLogins = await Promise.all(
      Array.from({ length: 3 }, (_, idx) =>
        auth.loginAsync(
          {
            username: 'admin',
            password: 'initial-password-123',
            deviceName: `Valid-${idx}`,
            clientDeviceId: `valid-dev-${idx}`,
          },
          'http://127.0.0.1:8080',
          '10.20.30.41',
        ),
      ),
    );
    expect(validLogins).toHaveLength(3);
    const fourthSequential = await auth.loginAsync(
      {
        username: 'admin',
        password: 'initial-password-123',
        deviceName: 'Valid-3',
        clientDeviceId: 'valid-dev-3',
      },
      'http://127.0.0.1:8080',
      '10.20.30.41',
    );
    expect(fourthSequential.deviceId).toBeTruthy();

    // 5b. Concurrent wrong hasValidAdminStepUpAsync burst cannot exceed 5
    const stepUpResults = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        auth.hasValidAdminStepUpAsync(
          {
            headers: { 'x-rokbot-admin-password': `bad-stepup-${idx}` },
            socket: { remoteAddress: '10.20.30.50' },
          } as unknown as http.IncomingMessage,
          `user:${admin.id}`,
        ),
      ),
    );
    expect(stepUpResults.every((v) => v === false)).toBe(true);
    const auditBlockedCount = db
      .listSecurityAuditLogs(50)
      .filter((a) => a.eventType === 'admin_stepup_rate_limited' && a.remoteIp === '10.20.30.50').length;
    expect(auditBlockedCount).toBe(5);

    // 5c. updateAdminProfileAsync password change preserves currentDeviceId/currentSessionId when supplied, revokes others
    const keepDev = validLogins[0]!;
    const otherDev = validLogins[1]!;
    const keepSess = auth.createAdminSession('admin', 'initial-password-123');
    const otherSess = auth.createAdminSession('admin', 'initial-password-123');
    const disconnectSpy = vi.spyOn(bus, 'disconnectOtherUserDevices');

    await auth.updateAdminProfileAsync(
      admin.id,
      { currentPassword: 'initial-password-123', newPassword: 'rotated-password-456' },
      { currentSessionId: keepSess.sessionId, currentDeviceId: keepDev.deviceId },
    );
    expect(db.getDeviceById(keepDev.deviceId)?.revokedAtMs).toBeNull();
    expect(db.getDeviceById(otherDev.deviceId)?.revokedAtMs).toBeTruthy();
    expect(
      db.db.prepare('SELECT id FROM admin_sessions WHERE id = ?').get(sha256Hex(keepSess.sessionId)),
    ).toBeDefined();
    expect(
      db.db.prepare('SELECT id FROM admin_sessions WHERE id = ?').get(sha256Hex(otherSess.sessionId)),
    ).toBeUndefined();
    expect(disconnectSpy).toHaveBeenCalledWith(admin.id, keepDev.deviceId);

    // Omitting currentSessionId & currentDeviceId revokes ALL remaining devices and sessions
    await auth.updateAdminProfile(admin.id, {
      currentPassword: 'rotated-password-456',
      newPassword: 'rotated-password-789',
    });
    expect(db.getDeviceById(keepDev.deviceId)?.revokedAtMs).toBeTruthy();
    expect(
      db.db.prepare('SELECT id FROM admin_sessions WHERE id = ?').get(sha256Hex(keepSess.sessionId)),
    ).toBeUndefined();

    // 5d. resetAdminPassword revokes newly paired devices, sessions, and disconnects SSE
    const afterChangeDev = await auth.loginAsync(
      { username: 'admin', password: 'rotated-password-789', deviceName: 'AfterChange' },
      'http://127.0.0.1:8080',
      '10.20.30.42',
    );
    auth.createAdminSession('admin', 'rotated-password-789');
    const resetRes = auth.resetAdminPassword('final-password-000', 'admin');
    expect(resetRes.revokedDevices).toBe(1);
    expect(resetRes.clearedSessions).toBe(1);
    expect(db.getDeviceById(afterChangeDev.deviceId)?.revokedAtMs).toBeTruthy();
  });

  it('6. P1-11: LinkPreviewService singlePinnedRequest sets agent: false', async () => {
    const cacheDir = makeTempDir('rokbot-w53-lp-');
    let capturedAgent: unknown = 'unset';
    vi.spyOn(https, 'request').mockImplementation(((opts: https.RequestOptions, cb?: (res: http.IncomingMessage) => void) => {
      capturedAgent = opts.agent;
      const req = new EventEmitter() as http.ClientRequest & { end: () => void; destroy: () => void };
      req.end = () => {
        const readable = Readable.from([Buffer.from('<html><head><title>Pinned</title></head></html>')]);
        const res = Object.assign(readable, {
          statusCode: 200,
          headers: { 'content-type': 'text/html' },
        });
        cb?.(res as unknown as http.IncomingMessage);
      };
      req.destroy = () => undefined;
      return req;
    }) as typeof https.request);

    const svc = new LinkPreviewService(cacheDir, {
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    const res = await svc.unfurl({ url: 'https://example.test/article', userId: 'u1', cacheOnly: false });
    expect(res.ok).toBe(true);
    expect(res.preview?.title).toBe('Pinned');
    expect(capturedAgent).toBe(false);
  });

  it('7. P1-12 & Perf-14: HostUpdateService serializes state mutations and batches notification inserts transactionally; AgyRemoteEventBridge batches task-done inserts', async () => {
    const dir = makeTempDir('rokbot-w53-updates-');
    const db = new HostDatabase(dir);
    cleanups.push(() => db.close());
    const bus = new EventBus(db);
    cleanups.push(() => bus.closeAll());

    const auth = new AuthService(db);
    const admin = auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });
    const u2 = auth.createUser({ username: 'user2', password: 'user2-password-123', role: 'member' });
    const u3 = auth.createUser({ username: 'user3', password: 'user3-password-123', role: 'member' });

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      // Stagger async delays so concurrent manifest fetches overlap
      if (url.includes('android')) {
        await new Promise((r) => setTimeout(r, 20));
        return new Response(JSON.stringify({ versionName: '0.2.50', versionCode: 50 }), { status: 200 });
      }
      if (url.includes('mac')) {
        await new Promise((r) => setTimeout(r, 5));
        return new Response(JSON.stringify({ version: '0.2.51' }), { status: 200 });
      }
      return new Response(JSON.stringify({ version: '0.2.52' }), { status: 200 });
    };

    const updates = new HostUpdatesService(db, bus, {
      dataDir: dir,
      fetchImpl: mockFetch,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });

    // Concurrent getManifest calls must preserve both cache entries without lost updates
    await Promise.all([
      updates.getManifest('android', { refresh: true }),
      updates.getManifest('mac', { refresh: true }),
      updates.getManifest('win', { refresh: true }),
    ]);

    // Concurrent broadcastUpdateNotification across platforms must preserve all pushed versions and batch SQLite inserts
    const txSpy = vi.spyOn(db.db, 'transaction');
    const [b1, b2] = await Promise.all([
      updates.broadcastUpdateNotification('android', { versionName: '0.2.50', versionCode: 50 }, { force: true }),
      updates.broadcastUpdateNotification('mac', { version: '0.2.51' }, { force: true }),
    ]);
    expect(b1.deliveredUsers).toBe(3);
    expect(b2.deliveredUsers).toBe(3);
    expect(txSpy).toHaveBeenCalled();

    const status = updates.getStatus();
    expect(status.platforms.android.versionName).toBe('0.2.50');
    expect(status.platforms.mac.versionName).toBe('0.2.51');
    expect(status.platforms.win.versionName).toBe('0.2.52');
    expect(status.platforms.android.lastPushedVersion).toBeTruthy();
    expect(status.platforms.mac.lastPushedVersion).toBeTruthy();

    for (const uid of [admin.id, u2.id, u3.id]) {
      const notifs = db.db
        .prepare("SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND type = 'update'")
        .get(uid) as { c: number };
      expect(notifs.c).toBe(2);
    }

    // AgyRemoteEventBridge.broadcastTaskDone wraps per-user inserts in a transaction
    const bridge = new AgyRemoteEventBridge(db, bus, {} as never);
    txSpy.mockClear();
    (bridge as unknown as {
      broadcastTaskDone: (info: { id?: string; title?: string; elapsedSec?: number }, machineId?: string, ownerUserId?: string) => void;
    }).broadcastTaskDone({ id: 'conv-w53', title: 'Batch Test', elapsedSec: 7 }, 'm-1');
    expect(txSpy).toHaveBeenCalledTimes(1);
    const pluginNotif = db.db
      .prepare("SELECT title FROM notifications WHERE user_id = ? AND type = 'plugin'")
      .get(admin.id) as { title: string } | undefined;
    expect(pluginNotif?.title).toBe('反重力 · 任务完成');
  });

  it('8. Perf-13: idx_turn_file_snapshots_created index exists, is used in EXPLAIN QUERY PLAN, and is restored on reopen', () => {
    const dir = makeTempDir('rokbot-w53-idx-');
    const db = new HostDatabase(dir);

    const explain = db.db
      .prepare('EXPLAIN QUERY PLAN SELECT id FROM turn_file_snapshots WHERE created_at_ms < ?')
      .all(Date.now()) as Array<{ detail: string }>;
    const plan = explain.map((r) => r.detail).join('\n');
    expect(plan).toContain('idx_turn_file_snapshots_created');

    // Simulate legacy DB missing the index, then reopen to verify bootstrap restores it
    db.db.exec('DROP INDEX IF EXISTS idx_turn_file_snapshots_created');
    db.close();
    const reopened = new HostDatabase(dir);
    cleanups.push(() => reopened.close());

    const idx = reopened.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_turn_file_snapshots_created'")
      .get() as { name: string } | undefined;
    expect(idx?.name).toBe('idx_turn_file_snapshots_created');
  });
});
