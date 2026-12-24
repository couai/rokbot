import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthService } from '../src/auth/service.js';
import { BoxManager } from '../src/box/client.js';
import { EventBus } from '../src/events/bus.js';
import { AgentKernel } from '../src/kernel/kernel.js';
import { ModelRouter } from '../src/kernel/router.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';
import { uuid } from '../src/util/ids.js';

const cleanups: Array<{ server?: HostServer; db?: HostDatabase; dir?: string }> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const item = cleanups.pop()!;
    if (item.server) await item.server.stop();
    if (item.db) item.db.close();
    if (item.dir) fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

function makeAgent(server: HostServer, opts: { id: string; ownerUserId: string; name: string; instructions?: string }) {
  const now = Date.now();
  server.db.insertAgent({
    id: opts.id,
    ownerUserId: opts.ownerUserId,
    name: opts.name,
    title: opts.name,
    description: 'desc',
    instructions: opts.instructions ?? '',
    role: 'assistant',
    avatarPath: null,
    avatarVersion: 1,
    avatarShape: 'circle',
    avatarColor: 'blue',
    avatarStyle: 'orb',
    isActive: false,
    isRunning: false,
    isComposingMessage: false,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAtMs: now,
    lastActivityAtMs: now,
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
  return server.db.getAgentRecord(opts.id)!;
}

async function setupHost() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r3-tracka-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: true,
  });
  await server.start(false);
  cleanups.push({ server, dir });

  const setupRes = await fetch(`${server.url}/admin/api/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', displayName: 'Admin', password: 'admin-password-1' }),
  });
  expect(setupRes.status).toBe(201);

  const adminLogin = server.auth.login(
    { deviceName: 'AdmDev', platform: 'desktop', clientDeviceId: 'adm-r3', username: 'admin', password: 'admin-password-1' },
    server.url,
  );
  const adminUser = server.db.getUserByUsername('admin')!;

  const memberUser = server.auth.createUser({
    username: 'bob',
    displayName: 'Bob',
    password: 'bob-password-1',
    role: 'member',
  });
  const memberLogin = server.auth.login(
    { deviceName: 'BobDev', platform: 'web', clientDeviceId: 'mem-r3', username: 'bob', password: 'bob-password-1' },
    server.url,
  );

  return {
    server,
    adminUser,
    adminToken: adminLogin.token,
    memberUser,
    memberToken: memberLogin.token,
  };
}

async function openSseCapture(url: string, token: string) {
  const ac = new AbortController();
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: ac.signal });
  expect(res.status).toBe(200);
  const events: Array<{ channel: string; payload: unknown }> = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';

  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let dataRaw = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('data:')) dataRaw += line.slice(5).trim();
          }
          if (dataRaw) {
            try {
              const parsed = JSON.parse(dataRaw) as { channel?: string; payload?: unknown };
              if (parsed && typeof parsed.channel === 'string') {
                events.push({ channel: parsed.channel, payload: parsed.payload });
              }
            } catch {
              // ignore
            }
          }
        }
      }
    } catch {
      // expected on abort
    }
  })();

  for (let i = 0; i < 40 && !events.some((e) => e.channel === 'box-disk-pressure'); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }

  return {
    events,
    close: async () => {
      ac.abort();
      await pump.catch(() => undefined);
    },
  };
}

describe('Round 3 Track A (Host Parity): Skill Reviews, Branching/Attachments, Templates/BulkRead & render_card', () => {
  it('A1: ProposeSkillUpdate fires without setScheduler(), creates activity_inbox + owner-scoped SSE, and applySkillReviewDecision resolves activity_inbox', async () => {
    // 1. Standalone AgentKernel WITHOUT calling setScheduler() still fires onSkillReview -> activity_inbox + SSE
    const standaloneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r3-standalone-'));
    const db = new HostDatabase(standaloneDir);
    cleanups.push({ db, dir: standaloneDir });
    const bus = new EventBus(db);
    const router = new ModelRouter(db, { forceDemoLlm: true });
    const boxManager = new BoxManager(db);
    const kernel = new AgentKernel(db, bus, router, boxManager);

    const now = Date.now();
    const standaloneUser = new AuthService(db).createUser({
      username: 'standalone',
      displayName: 'Standalone',
      password: 'password-1234',
      role: 'member',
    });
    db.insertAgent({
      id: 'standalone-bot',
      ownerUserId: standaloneUser.id,
      name: 'Standalone',
      title: 'Standalone',
      description: '',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 1,
      avatarShape: 'circle',
      avatarColor: 'blue',
      avatarStyle: 'orb',
      isActive: false,
      isRunning: false,
      isComposingMessage: false,
      hasUnread: false,
      unreadCount: 0,
      lastViewedAtMs: now,
      lastActivityAtMs: now,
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

    const toolRes = await kernel.tools.execute(
      'standalone-bot',
      standaloneUser.id,
      'ProposeSkillUpdate',
      { skillName: 'deploy-check', content: '# Deploy Check\nVerify health.', reason: 'Standardize release' },
      { conversationAgentId: 'standalone-bot' },
    );
    expect(toolRes.isError).toBeUndefined();
    const standaloneInbox = db.listActivityInbox(standaloneUser.id);
    expect(standaloneInbox.some((i) => i.kind === 'skills-review' && i.status === 'unread')).toBe(true);

    // 2. Full HostServer: SSE privacy + applySkillReviewDecision resolving activity_inbox
    const { server, adminToken, memberUser, memberToken } = await setupHost();
    const bobBot = makeAgent(server, { id: 'bot-bob-sr', ownerUserId: memberUser.id, name: 'Bob SR' });
    server.auth.createUser({
      username: 'charlie',
      displayName: 'Charlie',
      password: 'charlie-password-1',
      role: 'member',
    });
    const charlieToken = server.auth.login(
      { deviceName: 'CharDev', platform: 'web', clientDeviceId: 'chr-r3', username: 'charlie', password: 'charlie-password-1' },
      server.url,
    ).token;

    const adminSse = await openSseCapture(`${server.url}/events?channels=skills-review,activity-inbox,box-disk-pressure`, adminToken);
    const charlieSse = await openSseCapture(`${server.url}/events?channels=skills-review,activity-inbox,box-disk-pressure`, charlieToken);
    const bobSse = await openSseCapture(`${server.url}/events?channels=skills-review,activity-inbox,box-disk-pressure`, memberToken);

    const execRes = await server.kernel.tools.execute(
      bobBot.id,
      memberUser.id,
      'ProposeSkillUpdate',
      { skillName: 'code-audit', content: '# Audit', reason: 'Keep diffs clean' },
      { conversationAgentId: bobBot.id },
    );
    const reviewId = String((execRes.output as { reviewId: string }).reviewId);
    expect(reviewId).toMatch(/^srev-/);

    for (let i = 0; i < 40 && bobSse.events.filter((e) => e.channel === 'activity-inbox').length < 1; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(bobSse.events.some((e) => e.channel === 'skills-review')).toBe(true);
    expect(bobSse.events.some((e) => e.channel === 'activity-inbox')).toBe(true);
    // Admin must NOT see Bob's private activity-inbox events; another member (Charlie) must see NEITHER activity-inbox NOR skills-review!
    await new Promise((r) => setTimeout(r, 50));
    expect(adminSse.events.some((e) => e.channel === 'activity-inbox')).toBe(false);
    expect(charlieSse.events.some((e) => e.channel === 'activity-inbox')).toBe(false);
    expect(charlieSse.events.some((e) => e.channel === 'skills-review')).toBe(false);

    const bobItemsBefore = server.db.listActivityInbox(memberUser.id, { status: 'unread' });
    const matchItem = bobItemsBefore.find((i) => i.kind === 'skills-review' && i.payload?.reviewId === reviewId);
    expect(matchItem).toBeDefined();

    // Approve via HTTP -> resolves activity_inbox row + emits updated activity-inbox SSE
    const decRes = await fetch(`${server.url}/local/skills/reviews/${reviewId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(decRes.status).toBe(200);

    for (
      let i = 0;
      i < 40 &&
      !bobSse.events.some(
        (e) => e.channel === 'activity-inbox' && (e.payload as { action?: string }).action === 'updated',
      );
      i++
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const bobItemsAfter = server.db.listActivityInbox(memberUser.id);
    const resolvedItem = bobItemsAfter.find((i) => i.id === matchItem!.id);
    expect(resolvedItem?.status).toBe('resolved');

    await adminSse.close();
    await charlieSse.close();
    await bobSse.close();
  });

  it('A2: preserves instructions on branchConversation, resolves relative readAttachmentImage paths, and enforces agent access on /connect/attachment', async () => {
    const { server, adminUser, adminToken, memberUser, memberToken } = await setupHost();
    const bobBot = makeAgent(server, {
      id: 'bot-bob-br',
      ownerUserId: memberUser.id,
      name: 'Bob Branch',
      instructions: 'Always reply in strict JSON.',
    });
    const adminBot = makeAgent(server, {
      id: 'bot-adm-att',
      ownerUserId: adminUser.id,
      name: 'Admin Att',
    });

    const msg = server.db.appendTranscriptEntry(bobBot.id, {
      kind: 'message',
      id: 'msg-br-1',
      content: 'Start here',
      timestampMs: Date.now(),
    });

    const brRes = await fetch(`${server.url}/api/branchConversation`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: bobBot.id, toEntryId: msg.id, name: 'Forked Bot' }),
    });
    expect(brRes.status).toBe(200);
    const brJson = (await brRes.json()) as { agent: { id: string; instructions?: string } };
    const forkedRec = server.db.getAgentRecord(brJson.agent.id)!;
    expect(forkedRec.instructions).toBe('Always reply in strict JSON.');

    // Upload a tiny valid 1x1 PNG to bobBot and adminBot
    const pngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2f0AAAAASUVORK5CYII=';
    const bobUploaded = server.attachments.uploadSingle(bobBot.id, memberUser.id, 'pixel.png', pngBase64);
    const relFromBobRoot = path.relative(path.join(server.db.agentsDir, bobBot.id), bobUploaded.path);
    const admUploaded = server.attachments.uploadSingle(adminBot.id, adminUser.id, 'admin.png', pngBase64);

    // readAttachmentImage with relative path + agentId succeeds
    const readRelRes = await fetch(`${server.url}/api/readAttachmentImage`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: relFromBobRoot, agentId: bobBot.id }),
    });
    expect(readRelRes.status).toBe(200);
    const readRelJson = (await readRelRes.json()) as { dataUrl: string; width?: number };
    expect(readRelJson.dataUrl).toMatch(/^data:image\/png;base64,/);
    expect(readRelJson.width).toBe(1);

    // Invalid expectedAgentId containing '/' or '..' is rejected
    expect(() => server.attachments.resolveSafeAgentPath(relFromBobRoot, '../evil')).toThrow();
    expect(() => server.attachments.resolveSafeAgentPath(relFromBobRoot, 'a/b')).toThrow();

    // /connect/attachment enforces assertAgentAccess and rejects cross-user / uninferrable paths
    const okConn = await fetch(`${server.url}/connect/attachment`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: bobUploaded.path }),
    });
    expect(okConn.status).toBe(200);

    const okRelConn = await fetch(`${server.url}/connect/attachment`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: relFromBobRoot, agentId: bobBot.id }),
    });
    expect(okRelConn.status).toBe(200);

    // Member cannot read Admin's attachment via /connect/attachment
    const crossConn = await fetch(`${server.url}/connect/attachment`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: admUploaded.path }),
    });
    expect([403, 404]).toContain(crossConn.status);

    // Path outside agentsDir without agentId -> 403
    const outsideConn = await fetch(`${server.url}/connect/attachment`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: '/etc/passwd' }),
    });
    expect(outsideConn.status).toBe(403);
  });

  it('A3: createAgentFromTemplate hydrates built-in personas and POST /local/agents/read-all clears only caller unread bots', async () => {
    const { server, adminUser, memberUser, memberToken } = await setupHost();

    for (const [tplId, expectedTitle] of [
      ['general', 'All-round Assistant'],
      ['code-review', 'Code Review Specialist'],
      ['writing', 'Editorial & Writing Coach'],
      ['research', 'Deep Research Analyst'],
    ] as const) {
      const res = await fetch(`${server.url}/api/createAgentFromTemplate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ templateId: tplId }),
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as { agent: { id: string; title: string } };
      expect(json.agent.title).toBe(expectedTitle);
      const rec = server.db.getAgentRecord(json.agent.id)!;
      expect(rec.instructions?.length ?? 0).toBeGreaterThan(20);
    }

    // Mark two Bob bots unread and one Admin bot unread
    const bob1 = makeAgent(server, { id: 'bob-unread-1', ownerUserId: memberUser.id, name: 'Bob 1' });
    const bob2 = makeAgent(server, { id: 'bob-unread-2', ownerUserId: memberUser.id, name: 'Bob 2' });
    const adm1 = makeAgent(server, { id: 'adm-unread-1', ownerUserId: adminUser.id, name: 'Adm 1' });
    server.db.updateAgentFields(bob1.id, { hasUnread: true, unreadCount: 2 });
    server.db.updateAgentFields(bob2.id, { hasUnread: true, unreadCount: 5 });
    server.db.updateAgentFields(adm1.id, { hasUnread: true, unreadCount: 3 });

    const bobSse = await openSseCapture(`${server.url}/events?channels=agents,box-disk-pressure`, memberToken);

    const readAllRes = await fetch(`${server.url}/local/agents/read-all`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(readAllRes.status).toBe(200);
    const readAllJson = (await readAllRes.json()) as { ok: boolean; cleared: number };
    expect(readAllJson.ok).toBe(true);
    expect(readAllJson.cleared).toBeGreaterThanOrEqual(2);

    expect(server.db.getAgentRecord(bob1.id)!.hasUnread).toBe(false);
    expect(server.db.getAgentRecord(bob1.id)!.unreadCount).toBe(0);
    expect(server.db.getAgentRecord(bob2.id)!.hasUnread).toBe(false);
    expect(server.db.getAgentRecord(bob2.id)!.unreadCount).toBe(0);
    // Admin bot remains unread!
    expect(server.db.getAgentRecord(adm1.id)!.hasUnread).toBe(true);
    expect(server.db.getAgentRecord(adm1.id)!.unreadCount).toBe(3);

    for (let i = 0; i < 40 && !bobSse.events.some((e) => e.channel === 'agents'); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(bobSse.events.some((e) => e.channel === 'agents')).toBe(true);
    await bobSse.close();
  });

  it('A4: render_card normalizes canonical cardType aliases', async () => {
    const { server, memberUser } = await setupHost();
    const bot = makeAgent(server, { id: 'bot-cards', ownerUserId: memberUser.id, name: 'Cards' });

    const cases: Array<[string, string]> = [
      ['stock', 'finance-quote'],
      ['stock_quote', 'finance-quote'],
      ['Stock_Quote', 'finance-quote'],
      ['portfolio', 'finance-holdings'],
      ['holdings', 'finance-holdings'],
      ['travel', 'places'],
      ['place', 'places'],
      ['flight', 'flights'],
      ['hotel', 'hotels'],
      ['rental_car', 'rental-cars'],
      ['rental-car', 'rental-cars'],
      ['x_post', 'x-post'],
      ['calendar', 'calendar-event'],
      ['draft_message', 'draft-message'],
      ['mcp_app', 'mcp-app'],
      ['weather', 'weather'],
    ];

    for (const [inputType, expectedType] of cases) {
      const res = await server.kernel.tools.execute(
        bot.id,
        memberUser.id,
        'render_card',
        { cardType: inputType, data: { sample: true } },
        { conversationAgentId: bot.id },
      );
      expect(res.renderedCard?.cardType).toBe(expectedType);
      expect((res.output as { cardType: string }).cardType).toBe(expectedType);
    }
  });
});
