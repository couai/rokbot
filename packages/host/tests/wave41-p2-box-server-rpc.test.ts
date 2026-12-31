import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostLocalBoxClient } from '../src/box/local/client.js';
import { listFiles, MAX_LIST_FILES_ENTRIES } from '../src/box/local/files.js';
import { mouseAction } from '../src/box/local/window-actions.js';
import { setHuaweiAccount } from '../src/notifications/harmony-push.js';
import { PushDispatcher } from '../src/notifications/push.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { uuid } from '../src/util/ids.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function mkTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function bootServer() {
  const dir = mkTmpDir('rokbot-w41-');
  const server: HostServer = createHostServer({
    dataDir: dir,
    port: 0,
    host: '127.0.0.1',
    forceDemoLlm: true,
  });
  const admin = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'admin-password-1',
  });
  await server.start(false);
  cleanups.push(async () => {
    await server.stop();
  });

  const adminLogin = server.auth.login(
    {
      deviceName: 'AdminDesktop',
      platform: 'desktop',
      clientDeviceId: 'adm-desk-w41',
      username: 'admin',
      password: 'admin-password-1',
    },
    server.url,
  );

  const member = server.auth.createUser({
    username: 'member1',
    displayName: 'Member One',
    password: 'member-password-1',
    role: 'member',
  });
  const memberLogin = server.auth.login(
    {
      deviceName: 'MemberPhone',
      platform: 'ios',
      clientDeviceId: 'mem-w41',
      username: 'member1',
      password: 'member-password-1',
    },
    server.url,
  );

  const now = Date.now();
  const memberAgentId = 'member-bot-w41';
  server.db.insertAgent({
    id: memberAgentId,
    ownerUserId: member.id,
    name: 'Member Bot',
    title: 'Member Bot',
    description: 'Member test bot',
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

  return { dir, server, admin, adminToken: adminLogin.token, member, memberToken: memberLogin.token, memberAgentId };
}

describe('Wave 41 P2 cleanup: box/local, server/app, notifications/push, server/rpc', () => {
  /* ---------------- 1. box/local ---------------- */
  it('1a. enforces assertAvailable() at entry of exec, execStream, and all file methods on retired HostLocalBoxClient', async () => {
    const tmpDir = mkTmpDir('rokbot-w41-box-avail-');
    const wsDir = path.join(tmpDir, 'ws');
    const homeDir = path.join(tmpDir, 'home');
    const dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const client = new HostLocalBoxClient({
      agentId: 'main',
      workspaceRoot: wsDir,
      agentHomeDir: homeDir,
      allowedRoots: [wsDir, homeDir],
      fullFs: false,
      guiEnabled: false,
      vncAvailable: false,
      blockedPaths: [],
      hostDataDir: dataDir,
    });

    client.disposeWhenIdle();
    expect(client.released).toBe(true);

    await expect(client.exec({ command: 'echo hi' })).rejects.toMatchObject({ status: 503, code: 'unavailable' });
    expect(() => client.execStream({ command: 'echo hi' })).toThrowError(/released/i);
    await expect(client.statFile('/workspace/a.txt')).rejects.toMatchObject({ status: 503, code: 'unavailable' });
    await expect(client.listFiles('/workspace')).rejects.toMatchObject({ status: 503, code: 'unavailable' });
    await expect(client.readFileChunk('/workspace/a.txt')).rejects.toMatchObject({ status: 503, code: 'unavailable' });
    await expect(
      client.writeFileChunk({ path: '/workspace/a.txt', offset: 0, data: '' }),
    ).rejects.toMatchObject({ status: 503, code: 'unavailable' });
    await expect(client.mkdir('/workspace/sub')).rejects.toMatchObject({ status: 503, code: 'unavailable' });
    await expect(client.removeFile('/workspace/a.txt')).rejects.toMatchObject({ status: 503, code: 'unavailable' });
  });

  it('1b. bounds listFiles entries via MAX_LIST_FILES_ENTRIES and passes blockedPaths in removeFile symlink fast-path', async () => {
    expect(MAX_LIST_FILES_ENTRIES).toBeGreaterThan(0);

    const tmpDir = mkTmpDir('rokbot-w41-box-files-');
    const wsDir = path.join(tmpDir, 'ws');
    const homeDir = path.join(tmpDir, 'home');
    const dataDir = path.join(tmpDir, 'data');
    const blockedDir = path.join(wsDir, 'protected');
    fs.mkdirSync(blockedDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    for (let i = 0; i < 6; i += 1) {
      fs.writeFileSync(path.join(wsDir, `item-${i}.txt`), `v${i}`, 'utf8');
    }
    const paths = {
      resolvePath: (input: string) => path.resolve(wsDir, input),
      resolveWorkspaceFile: (input: string) => path.resolve(wsDir, input),
    };
    const bounded = await listFiles(paths, '.', false, 3);
    expect(bounded.truncated).toBe(true);
    expect((bounded.entries as Array<{ name: string }>).map((e) => e.name)).toEqual([
      'item-0.txt',
      'item-1.txt',
      'item-2.txt',
    ]);

    if (process.platform !== 'win32') {
      const target = path.join(wsDir, 'item-0.txt');
      const blockedLink = path.join(blockedDir, 'blocked-link.txt');
      const directBlockedLink = path.join(wsDir, 'direct-blocked-link.txt');
      fs.symlinkSync(target, blockedLink);

      const client = new HostLocalBoxClient({
        agentId: 'main',
        workspaceRoot: wsDir,
        agentHomeDir: homeDir,
        allowedRoots: [wsDir, homeDir],
        fullFs: false,
        guiEnabled: false,
        vncAvailable: false,
        blockedPaths: [blockedDir, directBlockedLink],
        hostDataDir: dataDir,
      });

      fs.symlinkSync(target, directBlockedLink);

      await expect(client.removeFile('/workspace/protected/blocked-link.txt', false, false)).rejects.toMatchObject({
        status: 403,
        code: 'path_forbidden',
      });
      await expect(client.removeFile('/workspace/direct-blocked-link.txt', false, false)).rejects.toMatchObject({
        status: 403,
        code: 'path_forbidden',
      });
      expect(fs.lstatSync(blockedLink).isSymbolicLink()).toBe(true);
      expect(fs.lstatSync(directBlockedLink).isSymbolicLink()).toBe(true);
    }
  });

  it('1c. validates Number.isFinite in window-actions mouseAction', () => {
    expect(mouseAction('/v1/mouse/move', { x: 10, y: 20 })).toEqual({ type: 'mouseMove', x: 10, y: 20 });
    expect(mouseAction('/v1/mouse/click', { x: '12', y: '34', count: 2 })).toEqual({
      type: 'mouseClick',
      x: 12,
      y: 34,
      button: 'left',
      clickCount: 2,
    });
    expect(mouseAction('/v1/mouse/drag', { fromX: 1, fromY: 2, toX: 3, toY: 4 })).toEqual({
      type: 'mouseDrag',
      fromX: 1,
      fromY: 2,
      toX: 3,
      toY: 4,
      button: 'left',
      durationMs: 250,
    });

    for (const [route, body] of [
      ['/v1/mouse/move', { x: Number.NaN, y: 10 }],
      ['/v1/mouse/move', { x: 10, y: Number.POSITIVE_INFINITY }],
      ['/v1/mouse/click', { x: 'not-a-number', y: 10 }],
      ['/v1/mouse/click', { x: 10, y: 10, count: Number.POSITIVE_INFINITY }],
      ['/v1/mouse/click', { x: '', y: 10 }],
      ['/v1/mouse/drag', { fromX: 0, fromY: 0, toX: Number.NEGATIVE_INFINITY, toY: 1 }],
      ['/v1/mouse/drag', { fromX: 0, fromY: 0, toX: 1, toY: 1, durationMs: Number.NaN }],
      ['/v1/mouse/scroll', { x: 0, y: 0, dx: 0, dy: true }],
    ] as Array<[string, Record<string, unknown>]>) {
      expect(() => mouseAction(route, body)).toThrowError(/finite number/i);
    }
  });

  /* ---------------- 2. server/app ---------------- */
  it('2a. serveAvatar rejects symlinked avatar files using lstat/O_NOFOLLOW', async () => {
    if (process.platform === 'win32') return;
    const { dir, server, adminToken } = await bootServer();
    const secretTarget = path.join(dir, 'outside-secret.png');
    fs.writeFileSync(secretTarget, 'SECRET_PNG_BYTES');
    const avatarDir = path.join(server.db.agentsDir, 'main');
    fs.mkdirSync(avatarDir, { recursive: true });
    const symlinkAvatar = path.join(avatarDir, 'avatar.png');
    fs.symlinkSync(secretTarget, symlinkAvatar);
    server.db.updateAgentFields('main', { avatarPath: symlinkAvatar, avatarVersion: 2 });

    const sig = server.db.signAvatarUrl('main', 2);
    const res = await fetch(`${server.url}/avatars/main?v=2&sig=${sig}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(res.status).toBe(404);
  });

  it('2b. /web/api/logout clears rokbot_web cookie only when authenticateDeviceRequestAsync succeeded', async () => {
    const { server } = await bootServer();

    const unauthLogout = await fetch(`${server.url}/web/api/logout`, {
      method: 'POST',
      headers: { 'x-rokbot-web': '1' },
    });
    expect(unauthLogout.status).toBe(200);
    expect(unauthLogout.headers.get('set-cookie')).toBeNull();

    const badCookieLogout = await fetch(`${server.url}/web/api/logout`, {
      method: 'POST',
      headers: { Cookie: 'rokbot_web=invalid-token', 'x-rokbot-web': '1' },
    });
    expect(badCookieLogout.status).toBe(200);
    expect(badCookieLogout.headers.get('set-cookie')).toBeNull();

    const webLoginRes = await fetch(`${server.url}/connect/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceName: 'AdminWeb',
        platform: 'web',
        clientDeviceId: 'adm-web-w41',
        username: 'admin',
        password: 'admin-password-1',
      }),
    });
    const webCookie = (webLoginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    expect(webCookie).toContain('rokbot_web=');

    const authLogout = await fetch(`${server.url}/web/api/logout`, {
      method: 'POST',
      headers: { Cookie: webCookie, 'x-rokbot-web': '1' },
    });
    expect(authLogout.status).toBe(200);
    const clearCookie = authLogout.headers.get('set-cookie') ?? '';
    expect(clearCookie).toContain('rokbot_web=');
    expect(clearCookie).toContain('Max-Age=0');
  });

  it('2c. rate-limits rejected /webhooks/trigger/:id auth failures and bounds webhook_deliveries inserts', async () => {
    const { server, admin } = await bootServer();
    const hookId = uuid();
    const secret = `sec-${uuid()}`;
    server.db.db
      .prepare(
        `INSERT INTO webhooks (id, agent_id, owner_user_id, name, direction, target_url, events_json, secret, enabled, created_at_ms)
         VALUES (?, 'main', ?, 'W41 Auth Flood Hook', 'inbound', '', '["*"]', ?, 1, ?)`,
      )
      .run(hookId, admin.id, secret, Date.now());

    const statuses: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      const res = await fetch(`${server.url}/webhooks/trigger/${hookId}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer wrong-token-${i}`,
        },
        body: JSON.stringify({ prompt: 'probe' }),
      });
      statuses.push(res.status);
    }

    expect(statuses.slice(0, 15).every((s) => s === 401)).toBe(true);
    expect(statuses.slice(15).every((s) => s === 429)).toBe(true);

    const rowCount = (
      server.db.db
        .prepare('SELECT COUNT(*) AS cnt FROM webhook_deliveries WHERE webhook_id = ?')
        .get(hookId) as { cnt: number }
    ).cnt;
    expect(rowCount).toBeLessThanOrEqual(5);
  });

  it('2d. /notifications/test resolves default agent for non-admin users and POST /notifications/:id/read runs in a transaction', async () => {
    const { server, member, memberToken, memberAgentId } = await bootServer();

    const testNotifRes = await fetch(`${server.url}/notifications/test`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${memberToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(testNotifRes.status).toBe(200);
    const testNotifJson = (await testNotifRes.json()) as { ok: boolean; notificationId: string };
    expect(testNotifJson.ok).toBe(true);

    const notifRow = server.db.db
      .prepare('SELECT agent_id, user_id FROM notifications WHERE id = ?')
      .get(testNotifJson.notificationId) as { agent_id: string; user_id: string } | undefined;
    expect(notifRow).toEqual({ agent_id: memberAgentId, user_id: member.id });

    const txSpy = vi.spyOn(server.db.db, 'transaction');
    const readRes = await fetch(
      `${server.url}/notifications/${encodeURIComponent(testNotifJson.notificationId)}/read`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${memberToken}` },
      },
    );
    expect(readRes.status).toBe(200);
    expect(txSpy).toHaveBeenCalled();

    const readIds = server.db.getJsonScope<string[]>(`notifications-read-ids:${member.id}`, []);
    expect(readIds).toContain(testNotifJson.notificationId);
  });

  /* ---------------- 3. notifications/push.ts ---------------- */
  it('3a. merges defaultSound/defaultPlaySound into huawei branch and reads notif_settings once per dispatch', async () => {
    const { server, member } = await bootServer();

    const { privateKey: rsaKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    setHuaweiAccount(server.db, {
      projectId: 'proj-w41',
      keyId: 'key-w41',
      subAccount: 'sub-w41',
      privateKey: rsaKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    });

    server.db.setJsonScope(`notif_settings:${member.id}`, {
      sound: 'ping-4-chime-a',
      playSound: false,
    });

    server.db.upsertDevice({
      id: 'dev-huawei-w41',
      userId: member.id,
      deviceName: 'Mate',
      platform: 'harmonyos',
      clientKind: 'harmonyos',
      clientDeviceId: 'hmos-1',
      bundleId: 'dev.rokbot.app',
      appVersion: '1.0.0',
      tokenHash: 'hash-huawei-w41',
      adminTrusted: false,
      pushCapable: true,
      pushConfig: { provider: 'huawei', huaweiToken: 'hw-tok-1' },
      createdAtMs: Date.now(),
      lastSeenAtMs: Date.now(),
    });
    server.db.upsertDevice({
      id: 'dev-wh-w41',
      userId: member.id,
      deviceName: 'Hook',
      platform: 'linux',
      clientKind: 'desktop',
      clientDeviceId: 'desk-wh-1',
      bundleId: 'dev.rokbot.app',
      appVersion: '1.0.0',
      tokenHash: 'hash-wh-w41',
      adminTrusted: false,
      pushCapable: true,
      pushConfig: { provider: 'webhook', webhookUrl: 'https://push.example.test/hook' },
      createdAtMs: Date.now(),
      lastSeenAtMs: Date.now(),
    });

    const getJsonScopeSpy = vi.spyOn(server.db, 'getJsonScope');
    const seenPayloads: PushDispatcher['dispatchToDeviceConfig'][] = [];
    const dispatcher = new PushDispatcher(
      server.db,
      async () => new Response(JSON.stringify({ code: '80000000' }), { status: 200 }),
      async () => [{ address: '93.184.216.34' }],
    );
    const dispatchCfgSpy = vi.spyOn(dispatcher, 'dispatchToDeviceConfig');
    void seenPayloads;

    const results = await dispatcher.dispatchToUserDevices(member.id, {
      title: 'Hello',
      body: 'World',
      notificationId: 'n-w41-1',
    });
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.delivered)).toBe(true);

    const notifSettingReads = getJsonScopeSpy.mock.calls.filter(
      ([scope]) => scope === `notif_settings:${member.id}`,
    );
    expect(notifSettingReads).toHaveLength(1);

    const huaweiCall = dispatchCfgSpy.mock.calls.find(([cfg]) => cfg?.provider === 'huawei');
    expect(huaweiCall?.[1]).toMatchObject({
      sound: 'ping-4-chime-a',
      playSound: false,
    });
  });

  it('3b. prunes stale push tokens on APNs 410 and FCM UNREGISTERED without revoking device auth', async () => {
    const { server, member } = await bootServer();
    const { privateKey: ecKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const apnsPem = ecKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    server.db.upsertDevice({
      id: 'dev-apns-410',
      userId: member.id,
      deviceName: 'iPhone',
      platform: 'ios',
      clientKind: 'ios',
      clientDeviceId: 'ios-410',
      bundleId: 'dev.rokbot.app',
      appVersion: '1.0.0',
      tokenHash: 'hash-apns-410',
      adminTrusted: false,
      pushCapable: true,
      pushConfig: {
        provider: 'apns',
        deviceToken: 'stale-apns-token',
        keyId: 'K1',
        teamId: 'T1',
        privateKey: apnsPem,
      },
      createdAtMs: Date.now(),
      lastSeenAtMs: Date.now(),
    });
    server.db.upsertDevice({
      id: 'dev-fcm-unreg',
      userId: member.id,
      deviceName: 'Pixel',
      platform: 'android',
      clientKind: 'android-native',
      clientDeviceId: 'and-unreg',
      bundleId: 'dev.rokbot.app',
      appVersion: '1.0.0',
      tokenHash: 'hash-fcm-unreg',
      adminTrusted: false,
      pushCapable: true,
      pushConfig: {
        provider: 'fcm',
        deviceToken: 'stale-fcm-token',
        projectId: 'proj-1',
        accessToken: 'acc-1',
      },
      createdAtMs: Date.now(),
      lastSeenAtMs: Date.now(),
    });

    const dispatcher = new PushDispatcher(
      server.db,
      async (url) => {
        if (String(url).includes('push.apple.com')) {
          return new Response(JSON.stringify({ reason: 'Unregistered' }), { status: 410 });
        }
        return new Response(
          JSON.stringify({
            error: {
              code: 404,
              status: 'NOT_FOUND',
              details: [{ errorCode: 'UNREGISTERED' }],
            },
          }),
          { status: 404 },
        );
      },
      async () => [{ address: '93.184.216.34' }],
    );

    const results = await dispatcher.dispatchToUserDevices(member.id, {
      title: 'Test',
      body: 'Prune',
    });
    expect(results).toHaveLength(2);
    expect(results.every((r) => !r.delivered)).toBe(true);

    const apnsDev = server.db.getDeviceById('dev-apns-410')!;
    const fcmDev = server.db.getDeviceById('dev-fcm-unreg')!;
    expect(apnsDev.revokedAtMs).toBeNull();
    expect(apnsDev.pushCapable).toBe(false);
    expect(apnsDev.pushConfig).toEqual({ provider: 'none' });
    expect(fcmDev.revokedAtMs).toBeNull();
    expect(fcmDev.pushCapable).toBe(false);
    expect(fcmDev.pushConfig).toEqual({ provider: 'none' });
  });

  /* ---------------- 4. server/rpc ---------------- */
  it('4a. branchConversation checks branched=0 and active topic_epoch on target and copied entries', async () => {
    const { server, memberToken, memberAgentId } = await bootServer();

    const eOld = server.db.appendTranscriptEntry(memberAgentId, {
      id: 'e-old',
      kind: 'message',
      role: 'user',
      content: 'Topic 0 message',
      timestampMs: Date.now(),
    } as never);
    const eBranched = server.db.appendTranscriptEntry(memberAgentId, {
      id: 'e-branched',
      kind: 'message',
      role: 'user',
      content: 'Will be marked branched',
      timestampMs: Date.now(),
    } as never);
    server.db.markBranchedFromSeq(memberAgentId, eBranched.seq!);

    // Archive topic 0 and start topic 1
    const freshRes = await fetch(`${server.url}/api/startFreshConversation`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: memberAgentId }),
    });
    expect(freshRes.status).toBe(200);

    server.db.appendTranscriptEntry(memberAgentId, {
      id: 'e-t1-a',
      kind: 'message',
      role: 'user',
      content: 'Topic 1 first',
      timestampMs: Date.now(),
    } as never);
    const eT1Branched = server.db.appendTranscriptEntry(memberAgentId, {
      id: 'e-t1-branched',
      kind: 'message',
      role: 'assistant',
      content: 'Topic 1 branched out',
      timestampMs: Date.now(),
    } as never);
    server.db.markBranchedFromSeq(memberAgentId, eT1Branched.seq!);
    server.db.appendTranscriptEntry(memberAgentId, {
      id: 'e-t1-b',
      kind: 'message',
      role: 'assistant',
      content: 'Topic 1 active reply',
      timestampMs: Date.now(),
    } as never);

    // Reject branching from archived topic entry
    const archivedBranch = await fetch(`${server.url}/api/branchConversation`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: memberAgentId, toEntryId: eOld.id }),
    });
    expect(archivedBranch.status).toBe(400);

    // Reject branching from branched entry
    const branchedTargetRes = await fetch(`${server.url}/api/branchConversation`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: memberAgentId, toEntryId: eT1Branched.id }),
    });
    expect(branchedTargetRes.status).toBe(400);

    // Branching from active topic entry copies ONLY active topic_epoch & branched=0 entries
    const okBranch = await fetch(`${server.url}/api/branchConversation`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: memberAgentId, toEntryId: 'e-t1-b' }),
    });
    expect(okBranch.status).toBe(200);
    const branchJson = (await okBranch.json()) as {
      ok: boolean;
      transcript: Array<{ id: string; content?: string }>;
    };
    const copiedContents = branchJson.transcript.map((e) => e.content).filter(Boolean);
    expect(copiedContents).toEqual(['Topic 1 first', 'Topic 1 active reply']);
  });

  it('4b. skillsCatalog includes unpublished global skills authored by the calling non-admin user', async () => {
    const { server, admin, member, memberToken, memberAgentId } = await bootServer();
    const now = Date.now();
    const insertSkill = server.db.db.prepare(
      'INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    insertSkill.run('sk-mem-global-unpub', null, 'Member Global Draft', '', 'body', member.id, 0, now, now);
    insertSkill.run('sk-adm-global-unpub', null, 'Admin Global Draft', '', 'body', admin.id, 0, now, now);
    insertSkill.run('sk-adm-global-pub', null, 'Admin Global Pub', '', 'body', admin.id, 1, now, now);
    insertSkill.run('sk-mem-agent', memberAgentId, 'Member Agent Skill', '', 'body', member.id, 0, now, now);
    insertSkill.run('sk-adm-agent', 'main', 'Admin Agent Skill', '', 'body', admin.id, 0, now, now);

    const res = await fetch(`${server.url}/api/skillsCatalog`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { items: Array<{ id: string }> };
    const ids = data.items.map((i) => i.id);
    expect(ids).toContain('sk-mem-global-unpub');
    expect(ids).toContain('sk-adm-global-pub');
    expect(ids).toContain('sk-mem-agent');
    expect(ids).not.toContain('sk-adm-global-unpub');
    expect(ids).not.toContain('sk-adm-agent');
  });

  it('4c. runSearchMessages does not call synchronous fs.existsSync on agent avatarPath', async () => {
    const { server, memberToken, memberAgentId } = await bootServer();
    const avatarPath = path.join(server.db.agentsDir, memberAgentId, 'avatar.png');
    server.db.updateAgentFields(memberAgentId, { avatarPath, avatarVersion: 3 });

    const existsSpy = vi.spyOn(fs, 'existsSync');
    const res = await fetch(`${server.url}/api/searchMessages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'Member Bot', includeBots: true }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { bots: Array<{ agentId: string; avatarUrl: string | null }> };
    expect(json.bots).toHaveLength(1);
    expect(json.bots[0]?.avatarUrl).toMatch(new RegExp(`^/avatars/${memberAgentId}\\?v=3&sig=`));
    expect(existsSpy).not.toHaveBeenCalledWith(avatarPath);
  });
});
