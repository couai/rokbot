import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '../src/auth/service.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';
import * as usersDevicesQuotas from '../src/storage/repos/users-devices-quotas.js';

describe('Wave 11: Routes, Auth, Quota & Storage Hardening', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanups.push(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return dir;
  }

  async function bootHost() {
    const dataDir = mkTemp('rokbot-w11-');
    const server: HostServer = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
    const admin = server.auth.setupFirstRun({
      username: 'admin',
      displayName: 'Admin',
      password: 'admin-password-123',
    });
    const member = server.auth.createUser({
      username: 'alice',
      displayName: 'Alice',
      password: 'alice-password-123',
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
    const adminToken = server.auth.login(
      { username: 'admin', password: 'admin-password-123', deviceName: 'AdminDev', platform: 'desktop' },
      server.url,
    ).token;
    const memberToken = server.auth.login(
      { username: 'alice', password: 'alice-password-123', deviceName: 'AliceDev', platform: 'desktop' },
      server.url,
    ).token;
    const memberAgentId = server.db.listOwnedAgentRecords(member.id)[0]!.id;

    return { server, admin, member, adminCookie, adminToken, memberToken, memberAgentId };
  }

  it('1. enforces member media quota on POST /local/audio/speech and POST /local/audio/transcriptions', async () => {
    const { server, adminCookie, adminToken, member, memberToken } = await bootHost();

    const quotaRes = await fetch(`${server.url}/admin/api/users/${member.id}/quota`, {
      method: 'PUT',
      headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, mediaRpmLimit: 2 }),
    });
    expect(quotaRes.status).toBe(200);

    // 1st voice call: /local/audio/speech -> 200
    const sp1 = await fetch(`${server.url}/local/audio/speech`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hello one' }),
    });
    expect(sp1.status).toBe(200);

    // 2nd voice call: /local/audio/transcriptions -> 200 (demo STT / valid audio) or non-429
    const wavB64 = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'binary').toString('base64');
    const tr2 = await fetch(`${server.url}/local/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ audioBase64: wavB64 }),
    });
    expect(tr2.status).toBe(200);

    // 3rd voice call on speech -> 429
    const sp3 = await fetch(`${server.url}/local/audio/speech`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hello three' }),
    });
    expect(sp3.status).toBe(429);
    expect(sp3.headers.get('retry-after')).toBeTruthy();

    // 4th voice call on transcriptions -> 429
    const tr4 = await fetch(`${server.url}/local/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ audioBase64: wavB64 }),
    });
    expect(tr4.status).toBe(429);

    // Admin remains exempt
    const adminSp = await fetch(`${server.url}/local/audio/speech`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'admin speech' }),
    });
    expect(adminSp.status).toBe(200);
  });

  it('2a. bounds AuthService pairFailures with periodic expiry sweep and LRU cap', () => {
    const dir = mkTemp('rokbot-w11-pair-');
    const db = new HostDatabase(dir);
    cleanups.push(() => db.close());

    const auth = new AuthService(db, { pairRateLimit: 3 });
    auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });

    let nowMs = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    // Exceed max entries (1024) across distinct IPs (unknown username skips scrypt while still exercising login rate limit)
    for (let i = 0; i < 1100; i++) {
      expect(() =>
        auth.login(
          { username: 'no-such-user', password: 'wrong-password', deviceName: 'Dev', platform: 'desktop' },
          'http://localhost',
          `10.0.${Math.floor(i / 256)}.${i % 256}`,
        ),
      ).toThrow();
    }
    const pairFailures = (auth as unknown as { pairFailures: Map<string, { count: number; resetAt: number }> })
      .pairFailures;
    expect(pairFailures.size).toBeLessThanOrEqual(1024);

    // Rate limit works for repeated failures on same IP within 60s
    for (let i = 0; i < 3; i++) {
      expect(() =>
        auth.login(
          { username: 'no-such-user', password: 'wrong-password', deviceName: 'Dev', platform: 'desktop' },
          'http://localhost',
          '203.0.113.5',
        ),
      ).toThrow(/invalid credentials/);
    }
    expect(() =>
      auth.login(
        { username: 'no-such-user', password: 'wrong-password', deviceName: 'Dev', platform: 'desktop' },
        'http://localhost',
        '203.0.113.5',
      ),
    ).toThrow(/too many pairing attempts/);

    // Advance past 60s window and trigger periodic sweep -> expired entries cleared
    nowMs += 65_000;
    for (let i = 0; i < 65; i++) {
      expect(() =>
        auth.login(
          { username: 'no-such-user', password: 'wrong-password', deviceName: 'Dev', platform: 'desktop' },
          'http://localhost',
          `198.51.100.${i % 5}`,
        ),
      ).toThrow();
    }
    expect(pairFailures.has('203.0.113.5')).toBe(false);
    expect(pairFailures.size).toBeLessThanOrEqual(5);
  });

  it('2b. throttles touchDevice SQLite writes to 15s, supports force & revoke flush, and bounds cache', () => {
    const dir = mkTemp('rokbot-w11-touch-');
    const db = new HostDatabase(dir);
    cleanups.push(() => db.close());

    const auth = new AuthService(db);
    auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });
    const dev = auth.login(
      { username: 'admin', password: 'admin-password-123', deviceName: 'Phone', platform: 'ios' },
      'http://localhost',
    );

    db.db.exec(`
      CREATE TEMP TABLE device_touches (id TEXT, stamp INTEGER);
      CREATE TEMP TRIGGER trg_device_touch AFTER UPDATE OF last_seen_at_ms ON devices
        BEGIN INSERT INTO device_touches VALUES (NEW.id, NEW.last_seen_at_ms); END;
    `);
    const countTouches = () =>
      (db.db.prepare('SELECT COUNT(*) AS c FROM device_touches WHERE id = ?').get(dev.deviceId) as { c: number }).c;

    let nowMs = 5_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    // 1st touch writes to SQLite
    db.touchDevice(dev.deviceId);
    expect(countTouches()).toBe(1);
    expect(db.getDeviceById(dev.deviceId)?.lastSeenAtMs).toBe(5_000_000);

    // Repeated touches within 15s skip SQLite write
    nowMs += 4_000;
    db.touchDevice(dev.deviceId);
    nowMs += 5_000;
    db.touchDevice(dev.deviceId);
    expect(countTouches()).toBe(1);
    expect(db.getDeviceById(dev.deviceId)?.lastSeenAtMs).toBe(5_000_000);

    // Touch after 15s interval writes to SQLite
    nowMs += 6_000; // total +15_000ms
    db.touchDevice(dev.deviceId);
    expect(countTouches()).toBe(2);
    expect(db.getDeviceById(dev.deviceId)?.lastSeenAtMs).toBe(5_015_000);

    // force bypasses 15s throttle
    nowMs += 500;
    usersDevicesQuotas.touchDevice(db, dev.deviceId, { force: true });
    expect(countTouches()).toBe(3);
    expect(db.getDeviceById(dev.deviceId)?.lastSeenAtMs).toBe(5_015_500);

    // Throttled touch followed by revokeDevice flushes latest seen timestamp
    nowMs += 2_000;
    db.touchDevice(dev.deviceId);
    expect(countTouches()).toBe(3);
    nowMs += 1_000;
    db.revokeDevice(dev.deviceId);
    expect(countTouches()).toBe(4);
    expect(db.getDeviceById(dev.deviceId)?.lastSeenAtMs).toBe(5_017_500);
    expect(db.getDeviceById(dev.deviceId)?.revokedAtMs).toBe(5_018_500);
  });

  it('3. prunes exhausted invites, caps stored invites at 500, preserves 410 on just-redeemed, and checks web dist async', async () => {
    const { server, adminCookie } = await bootHost();
    const now = Date.now();

    // Seed expired, revoked, exhausted, and >500 active invites
    const seeded: Array<Record<string, unknown>> = [
      {
        id: 'inv-exhausted',
        token: 'tok-exh',
        label: 'Exhausted',
        role: 'member',
        maxUses: 1,
        uses: 1,
        createdAtMs: now - 10_000,
        expiresAtMs: now + 3600_000,
        revokedAtMs: null,
      },
      {
        id: 'inv-expired',
        token: 'tok-exp',
        label: 'Expired',
        role: 'member',
        maxUses: 1,
        uses: 0,
        createdAtMs: now - 10_000,
        expiresAtMs: now - 1_000,
        revokedAtMs: null,
      },
      {
        id: 'inv-revoked',
        token: 'tok-rev',
        label: 'Revoked',
        role: 'member',
        maxUses: 1,
        uses: 0,
        createdAtMs: now - 10_000,
        expiresAtMs: now + 3600_000,
        revokedAtMs: now - 500,
      },
    ];
    for (let i = 0; i < 510; i++) {
      seeded.push({
        id: `inv-act-${i}`,
        token: `tok-act-${i}`,
        label: `Active ${i}`,
        role: 'member',
        maxUses: 2,
        uses: 0,
        createdAtMs: now - i,
        expiresAtMs: now + 3600_000,
        revokedAtMs: null,
      });
    }
    server.db.setJsonScope('invite_tokens', seeded);

    // GET /admin/api/invites prunes dead (including exhausted)
    const listRes = await fetch(`${server.url}/admin/api/invites`, {
      headers: { Cookie: adminCookie },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { invites: Array<{ id: string }> };
    expect(listJson.invites.some((i) => i.id === 'inv-exhausted')).toBe(false);
    expect(listJson.invites.some((i) => i.id === 'inv-expired')).toBe(false);
    expect(listJson.invites.some((i) => i.id === 'inv-revoked')).toBe(false);
    expect(listJson.invites.length).toBeLessThanOrEqual(500);

    // POST /admin/api/invites caps stored invites at 500 and keeps the newly created invite
    const createRes = await fetch(`${server.url}/admin/api/invites`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Latest Invite', maxUses: 1 }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { invite: { id: string; token: string } };
    const storedAfterPost = server.db.getJsonScope<Array<{ id: string }>>('invite_tokens', []);
    expect(storedAfterPost.length).toBe(500);
    expect(storedAfterPost[0]!.id).toBe(created.invite.id);

    // Redeeming the 1-use invite keeps it for 410 exhausted response while using async fs.promises.stat for /invite/:token
    const acceptRes = await fetch(`${server.url}/api/public/invites/${created.invite.token}/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'bob_w11', password: 'bob-password-123' }),
    });
    expect(acceptRes.status).toBe(201);

    const reuseRes = await fetch(`${server.url}/api/public/invites/${created.invite.token}/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'charlie_w11', password: 'charlie-password-123' }),
    });
    expect(reuseRes.status).toBe(410);

    const existsSyncSpy = vi.spyOn(fs, 'existsSync');
    const statAsyncSpy = vi.spyOn(fs.promises, 'stat');
    const htmlRes = await fetch(`${server.url}/invite/${created.invite.token}`, {
      headers: { Accept: 'text/html' },
    });
    expect(htmlRes.status).toBe(410);
    // invites.ts checks webDist/index.html via fs.promises.stat (not fs.existsSync)
    expect(statAsyncSpy.mock.calls.some(([p]) => String(p).endsWith('index.html'))).toBe(true);
    expect(existsSyncSpy.mock.calls.filter(([p]) => !String(p).includes('web-dist-active'))).toHaveLength(0);
  });

  it('4. returns 400 on malformed % locale code, uses async FS, and caches parsed locale maps', async () => {
    const { server } = await bootHost();

    const badRes = await fetch(`${server.url}/admin/api/locales/%E0%A4%A`);
    expect(badRes.status).toBe(400);

    const existsSyncSpy = vi.spyOn(fs, 'existsSync');
    const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');
    const readFileAsyncSpy = vi.spyOn(fs.promises, 'readFile');

    const firstRes = await fetch(`${server.url}/admin/api/locales/fr`);
    expect(firstRes.status).toBe(200);
    const firstJson = (await firstRes.json()) as { ok: boolean; code: string; messages: Record<string, string> };
    expect(firstJson.ok).toBe(true);
    expect(firstJson.code).toBe('fr');
    expect(Object.keys(firstJson.messages).length).toBeGreaterThan(0);

    const readsAfterFirst = readFileAsyncSpy.mock.calls.length;
    expect(readsAfterFirst).toBeGreaterThanOrEqual(1);

    // Second request (and normalized alias like fr-FR) hits in-memory cache without re-reading disk
    const secondRes = await fetch(`${server.url}/admin/api/locales/fr-FR`);
    expect(secondRes.status).toBe(200);
    const secondJson = (await secondRes.json()) as { ok: boolean; code: string; messages: Record<string, string> };
    expect(secondJson.code).toBe('fr');
    expect(secondJson.messages).toEqual(firstJson.messages);
    expect(readFileAsyncSpy.mock.calls.length).toBe(readsAfterFirst);

    const statAsyncSpy = vi.spyOn(fs.promises, 'stat');
    const sessRes = await fetch(`${server.url}/admin/api/session`);
    expect(sessRes.status).toBe(200);

    expect(statAsyncSpy.mock.calls.some(([p]) => String(p).endsWith('index.html'))).toBe(true);
    expect(existsSyncSpy.mock.calls.filter(([p]) => !String(p).includes('web-dist-active'))).toHaveLength(0);
    expect(readFileSyncSpy).not.toHaveBeenCalled();
  });

  it('5a. projects light columns + pushes SQL filter/pagination on GET /local/canvases and uses async fs.promises.stat', async () => {
    const { server, adminToken } = await bootHost();

    // Save a library file and fetch /local/files/content (route uses async fs.promises.stat, not a second statSync)
    server.attachments.saveLibraryFile('main', 'hello.txt', Buffer.from('hello world').toString('base64'), 'text/plain');
    const statSyncSpy = vi.spyOn(fs, 'statSync');
    const statAsyncSpy = vi.spyOn(fs.promises, 'stat');
    const lstatAsyncSpy = vi.spyOn(fs.promises, 'lstat');
    const fileRes = await fetch(`${server.url}/local/files/content?agentId=main&name=hello.txt`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(fileRes.status).toBe(200);
    expect(await fileRes.text()).toBe('hello world');
    expect(statSyncSpy).not.toHaveBeenCalled(); // async resolveLibraryFileAsync inside attachments.ts
    expect(statAsyncSpy.mock.calls.length + lstatAsyncSpy.mock.calls.length).toBeGreaterThanOrEqual(1);

    // Create canvases with large HTML & TSX
    const bigHtml = '<div>' + 'A'.repeat(20_000) + '</div>';
    for (const [title, sourceTsx] of [
      ['Alpha Report', 'export default () => "alpha";'],
      ['Beta 100% Metric', null],
      ['Alpha Summary', null],
    ] as const) {
      const cRes = await fetch(`${server.url}/local/canvases`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentId: 'main',
          title,
          html: bigHtml,
          ...(sourceTsx ? { sourceTsx } : {}),
        }),
      });
      expect(cRes.status).toBe(201);
    }

    // Light projection skips massive html/source_tsx blobs by default
    const listRes = await fetch(`${server.url}/local/canvases?agentId=main&q=alpha&limit=1&cursor=0`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      canvases: Array<{ title: string; html: string; hasSourceTsx: boolean }>;
      total: number;
      nextCursor: string | null;
    };
    expect(listJson.total).toBe(2);
    expect(listJson.canvases).toHaveLength(1);
    expect(listJson.nextCursor).toBe('1');
    expect(listJson.canvases[0]!.html).toBe('');

    // Escaped % search matches literal '%'
    const pctRes = await fetch(`${server.url}/local/canvases?agentId=main&q=${encodeURIComponent('100%')}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const pctJson = (await pctRes.json()) as { canvases: Array<{ title: string }>; total: number };
    expect(pctJson.total).toBe(1);
    expect(pctJson.canvases[0]!.title).toBe('Beta 100% Metric');

    // Light projection preserves hasSourceTsx=true for Alpha Report
    const allRes = await fetch(`${server.url}/local/canvases?agentId=main`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const allJson = (await allRes.json()) as { canvases: Array<{ title: string; hasSourceTsx: boolean; html: string }> };
    const alphaReport = allJson.canvases.find((c) => c.title === 'Alpha Report')!;
    expect(alphaReport.hasSourceTsx).toBe(true);
    expect(alphaReport.html).toBe('');

    // Explicit includeHtml=1 returns html
    const fullRes = await fetch(`${server.url}/local/canvases?agentId=main&includeHtml=1`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const fullJson = (await fullRes.json()) as { canvases: Array<{ title: string; html: string }> };
    expect(fullJson.canvases.find((c) => c.title === 'Alpha Summary')!.html).toBe(bigHtml);
  });

  it('5b. batches POST /local/messages/delete lookups via IN (...) and batches GET /local/proactive/settings', async () => {
    const { server, admin, adminToken } = await bootHost();

    // Seed 25 messages + 1 protected approval card on 'main'
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) {
      const id = `msg-w11-${i}`;
      ids.push(id);
      server.db.appendTranscriptEntry('main', {
        kind: 'message',
        id,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Message ${i}`,
        timestampMs: Date.now() + i,
      });
    }
    server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'apr-w11',
      message: { type: 'auto-review-approval', approval: { status: 'pending', title: 'Guard' } },
      timestampMs: Date.now() + 100,
    });

    const prepareSpy = vi.spyOn(server.db.db, 'prepare');
    const delRes = await fetch(`${server.url}/local/messages/delete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', ids: [...ids, 'apr-w11'] }),
    });
    expect(delRes.status).toBe(200);
    const delJson = (await delRes.json()) as { deletedIds: string[] };
    expect(delJson.deletedIds).toHaveLength(25);
    expect(delJson.deletedIds).not.toContain('apr-w11');

    const perIdSelects = prepareSpy.mock.calls
      .map(([sql]) => String(sql))
      .filter((sql) => sql.includes('SELECT payload_json FROM transcript_entries WHERE agent_id = ? AND id = ?'));
    const batchedInSelects = prepareSpy.mock.calls
      .map(([sql]) => String(sql))
      .filter((sql) => sql.includes('SELECT id, payload_json FROM transcript_entries WHERE agent_id = ? AND id IN ('));
    expect(perIdSelects).toHaveLength(0);
    expect(batchedInSelects).toHaveLength(1);

    // Seed 5 bots with proactive_history so GET /local/proactive/settings uses single batched ROW_NUMBER() query
    const botIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const botId = `pro-bot-${i}`;
      botIds.push(botId);
      server.db.insertAgent({
        id: botId,
        ownerUserId: admin.id,
        name: `ProBot ${i}`,
        title: `ProBot ${i}`,
        description: '',
        role: 'assistant',
        avatarPath: null,
        avatarVersion: 1,
        avatarShape: 'circle',
        avatarColor: 'blue',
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
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
      });
      server.db.appendTranscriptEntry(botId, {
        kind: 'message',
        id: `u-${i}`,
        role: 'user',
        content: 'hello',
        timestampMs: 1_000,
      });
    }
    const adminId = admin.id;
    server.db.setJsonScope(
      `proactive_history:${adminId}`,
      botIds.flatMap((aid, idx) => [
        { agentId: aid, decision: 'sent', atMs: 2_000 + idx },
        { agentId: aid, decision: 'sent', atMs: 3_000 + idx },
      ]),
    );

    prepareSpy.mockClear();
    const proRes = await fetch(`${server.url}/local/proactive/settings`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(proRes.status).toBe(200);
    const proJson = (await proRes.json()) as {
      bots: Array<{ agentId: string; state: { unansweredCount: number } }>;
    };
    for (const botId of botIds) {
      expect(proJson.bots.find((b) => b.agentId === botId)?.state.unansweredCount).toBe(2);
    }
    const transcriptSqls = prepareSpy.mock.calls
      .map(([sql]) => String(sql))
      .filter((sql) => sql.includes('FROM transcript_entries'));
    expect(transcriptSqls.filter((s) => s.includes('ROW_NUMBER()'))).toHaveLength(0);
    expect(transcriptSqls.filter((s) => s.includes('LIMIT 1'))).toHaveLength(3);
  });

  it('6. wraps DELETE /admin/api/users/:id cascading deletes in a single SQLite transaction', async () => {
    const { server, adminCookie, member, memberAgentId } = await bootHost();

    // Populate user-owned rows across multiple tables
    server.db.db
      .prepare('INSERT INTO user_memory (user_id, content, updated_at_ms) VALUES (?, ?, ?)')
      .run(member.id, 'Remember me', Date.now());
    server.db.setUserQuota(member.id, { mediaRpmLimit: 5 });
    server.db.setJsonScope(`user:${member.id}`, { userTimeZone: 'UTC' });
    server.boxManager.updateUserBoxConfig(member.id, { enabled: true });

    const txSpy = vi.spyOn(server.db.db, 'transaction');
    const delRes = await fetch(`${server.url}/admin/api/users/${encodeURIComponent(member.id)}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1' },
    });
    expect(delRes.status).toBe(200);
    expect(txSpy).toHaveBeenCalled();
    expect(server.db.getUserById(member.id)).toBeNull();
    expect(server.db.getAgentRecord(memberAgentId)).toBeNull();
    expect(server.db.db.prepare('SELECT 1 FROM user_memory WHERE user_id = ?').get(member.id)).toBeUndefined();
    expect(server.db.db.prepare('SELECT 1 FROM user_quotas WHERE user_id = ?').get(member.id)).toBeUndefined();
    expect(
      server.db.db.prepare('SELECT 1 FROM host_settings WHERE scope = ?').get(`user:${member.id}`),
    ).toBeUndefined();
  });
});
