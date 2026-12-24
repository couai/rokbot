import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GroupOrchestrator, MAX_GROUP_INITIAL_SPEAKERS } from '../src/kernel/group-orchestrator.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import type { AgentRecord } from '../src/storage/db.js';

const cleanups: Array<{ server?: HostServer; dir?: string }> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const item = cleanups.pop()!;
    if (item.server) await item.server.stop();
    if (item.dir) fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

function makeAgent(
  server: HostServer,
  opts: { id: string; ownerUserId: string; name: string; isGroup?: boolean },
): AgentRecord {
  const now = Date.now();
  server.db.insertAgent({
    id: opts.id,
    ownerUserId: opts.ownerUserId,
    name: opts.name,
    title: opts.name,
    description: '',
    instructions: '',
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
    isGroup: Boolean(opts.isGroup),
    voice: {},
    createdAtMs: now,
    updatedAtMs: now,
  });
  return server.db.getAgentRecord(opts.id)!;
}

async function setupTwoMemberHost() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-challenger-r6-'));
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

  const memberA = server.auth.createUser({
    username: 'alice',
    displayName: 'Alice',
    password: 'alice-password-1',
    role: 'member',
  });
  const memberALogin = server.auth.login(
    { deviceName: 'AliceMac', platform: 'desktop', clientDeviceId: 'alice-r6', username: 'alice', password: 'alice-password-1' },
    server.url,
  );

  const memberB = server.auth.createUser({
    username: 'bob',
    displayName: 'Bob',
    password: 'bob-password-1',
    role: 'member',
  });
  const memberBLogin = server.auth.login(
    { deviceName: 'BobPhone', platform: 'ios', clientDeviceId: 'bob-r6', username: 'bob', password: 'bob-password-1' },
    server.url,
  );

  return {
    server,
    memberA,
    memberAToken: memberALogin.token,
    memberB,
    memberBToken: memberBLogin.token,
  };
}

async function readSseUntil(
  url: string,
  token: string,
  headers: Record<string, string>,
  stopPredicate: (frames: Array<{ id?: string; channel: string; payload: unknown }>) => boolean,
  timeoutMs = 1500,
) {
  const ac = new AbortController();
  const frames: Array<{ id?: string; channel: string; payload: unknown }> = [];
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, ...headers },
    signal: ac.signal,
  });
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline && !stopPredicate(frames)) {
      const readPromise = reader.read();
      const timeoutPromise = new Promise<{ done: true; value: undefined }>((resolve) =>
        setTimeout(() => resolve({ done: true, value: undefined }), 200),
      );
      const { done, value } = await Promise.race([readPromise, timeoutPromise]);
      if (value) {
        buf += dec.decode(value, { stream: true });
        const parts = buf.split('\n\n');
        buf = parts.pop() ?? '';
        for (const chunk of parts) {
          let id: string | undefined;
          let dataLine = '';
          for (const line of chunk.split('\n')) {
            if (line.startsWith('id:')) id = line.slice(3).trim();
            if (line.startsWith('data:')) dataLine += line.slice(5).trim();
          }
          if (dataLine) {
            try {
              const parsed = JSON.parse(dataLine) as { channel: string; payload: unknown };
              frames.push({ id, channel: parsed.channel, payload: parsed.payload });
            } catch {
              // ignore non-json
            }
          }
        }
      }
      if (done) break;
    }
  } finally {
    ac.abort();
  }
  return frames;
}

describe('Challenger R6 Host Probes (A1, A2)', () => {
  it('A1: probes @everyone/@all/@所有人 email rejections, punctuation/code forms, >8 ordering, and anti-loop guard', async () => {
    const { server, memberA } = await setupTwoMemberHost();
    const orch = new GroupOrchestrator(server.db);
    expect(MAX_GROUP_INITIAL_SPEAKERS).toBe(8);

    const group = makeAgent(server, { id: 'grp-ch', ownerUserId: memberA.id, name: 'Council', isGroup: true });
    const members: AgentRecord[] = [];
    for (let i = 1; i <= 10; i++) {
      members.push(makeAgent(server, { id: `m-${i}`, ownerUserId: memberA.id, name: `Bot${i}` }));
    }
    server.db.setGroupMembers(group.id, members.map((m) => m.id));

    // Emails must NOT trigger broadcast
    for (const emailPrompt of [
      'Send invoice to user@everyone.org today',
      'Mail admin@all.io and ops@everyone.co.uk',
      'Email foo@所有人.cn',
      'Direct foo@everyone without tld',
    ]) {
      const picked = orch.selectInitialSpeakers(group, emailPrompt);
      expect(picked.map((m) => m.name), `prompt: ${emailPrompt}`).toEqual(['Bot1', 'Bot2', 'Bot3']);
    }

    // Punctuation & code-adjacent tokens MUST trigger broadcast
    for (const broadcastPrompt of [
      '@all!',
      '（@所有人）',
      '@everyone,@Bot2',
      '(@everyone)',
      '"@all"',
      '@EVERYONE please respond',
      '请@所有人。',
    ]) {
      const picked = orch.selectInitialSpeakers(group, broadcastPrompt);
      expect(picked, `prompt: ${broadcastPrompt}`).toHaveLength(8);
    }

    // Explicit @Bot2 after comma with @everyone puts Bot2 first
    const commaPick = orch.selectInitialSpeakers(group, '@everyone,@Bot2');
    expect(commaPick[0]!.name).toBe('Bot2');
    expect(commaPick).toHaveLength(8);

    // >8 members ordering & cap: @Bot9 mentioned explicitly must appear first, @Bot10 second if also mentioned
    const bot9First = orch.selectInitialSpeakers(group, 'Hey @everyone please include @Bot9!');
    expect(bot9First).toHaveLength(8);
    expect(bot9First[0]!.name).toBe('Bot9');
    expect(bot9First.slice(1).map((m) => m.name)).toEqual(['Bot1', 'Bot2', 'Bot3', 'Bot4', 'Bot5', 'Bot6', 'Bot7']);

    const orderedExplicit = orch.selectInitialSpeakers(group, '@Bot10 and @Bot9 with @everyone');
    expect(orderedExplicit).toHaveLength(8);
    expect(orderedExplicit.slice(0, 2).map((m) => m.name)).toEqual(['Bot10', 'Bot9']);

    // extractFollowUpMentions must NOT loop when bot replies with @everyone/@all/@所有人
    expect(
      orch.extractFollowUpMentions(group, 'm-1', '@everyone @all @所有人 thoughts?', new Set(['m-1']), 0),
    ).toEqual([]);
    // If bot replies with @everyone AND explicit @Bot2, only Bot2 (not all 8) is returned
    const singleFollowUp = orch.extractFollowUpMentions(
      group,
      'm-1',
      '@everyone hey @Bot2 can you verify?',
      new Set(['m-1']),
      0,
    );
    expect(singleFollowUp.map((m) => m.name)).toEqual(['Bot2']);
  });

  it('A2: enforces strict Last-Event-ID cross-user isolation (ownerUserId + agentId-scoped events) and evicted IDs', async () => {
    const { server, memberA, memberB, memberBToken } = await setupTwoMemberHost();

    const aliceBot = makeAgent(server, { id: 'alice-bot-1', ownerUserId: memberA.id, name: 'AliceBot' });
    const bobBot = makeAgent(server, { id: 'bob-bot-1', ownerUserId: memberB.id, name: 'BobBot' });

    server.db.addTray({
      userId: memberA.id,
      agentId: aliceBot.id,
      category: 'system',
      title: 'Alice Secret Tray',
      body: 'Private to Alice',
    });
    server.db.addTray({
      userId: memberB.id,
      agentId: bobBot.id,
      category: 'system',
      title: 'Bob Own Tray',
      body: 'Visible to Bob',
    });

    // 1) Cross-user Last-Event-ID with ownerUserId set to memberA
    const aliceOwnerEvtId = server.bus.publish(
      'activity-inbox',
      { id: 'alice-act-1', title: 'Alice Private' },
      { ownerUserId: memberA.id },
    );

    const bobFrames1 = await readSseUntil(
      `${server.url}/events?channels=agents,tray,activity-inbox`,
      memberBToken,
      { 'Last-Event-ID': aliceOwnerEvtId },
      (frames) => frames.some((f) => f.channel === 'agents') && frames.some((f) => f.channel === 'tray'),
    );

    expect(bobFrames1.some((f) => f.channel === 'activity-inbox')).toBe(false);
    const agentsFrame1 = bobFrames1.find((f) => f.channel === 'agents');
    expect(agentsFrame1).toBeDefined();
    const agentIds1 = ((agentsFrame1!.payload as { agents: Array<{ id: string }> }).agents ?? []).map((a) => a.id);
    expect(agentIds1).toContain(bobBot.id);
    expect(agentIds1).not.toContain(aliceBot.id);

    const trayFrame1 = bobFrames1.find((f) => f.channel === 'tray');
    expect(trayFrame1).toBeDefined();
    const trays1 = (trayFrame1!.payload as { trays: Array<{ agentId: string; title: string }> }).trays;
    expect(trays1.some((t) => t.title === 'Bob Own Tray')).toBe(true);
    expect(trays1.some((t) => t.title === 'Alice Secret Tray' || t.agentId === aliceBot.id)).toBe(false);

    // 2) Cross-user Last-Event-ID for an agentId-scoped event published without ownerUserId (e.g. scheduler 'automations')
    const aliceAutoEvtId = server.bus.publish(
      'automations',
      { agentId: aliceBot.id, automationId: 'auto-secret-1' },
      { agentId: aliceBot.id },
    );

    const bobFrames2 = await readSseUntil(
      `${server.url}/events?channels=agents,tray,automations`,
      memberBToken,
      { 'Last-Event-ID': aliceAutoEvtId },
      (frames) => frames.some((f) => f.channel === 'agents') && frames.some((f) => f.channel === 'tray'),
    );

    expect(bobFrames2.some((f) => f.channel === 'automations')).toBe(false);
    expect(bobFrames2.some((f) => f.channel === 'agents')).toBe(true);
    const trayFrame2 = bobFrames2.find((f) => f.channel === 'tray');
    expect(trayFrame2).toBeDefined();
    const trays2 = (trayFrame2!.payload as { trays: Array<{ agentId: string; title: string }> }).trays;
    expect(trays2.some((t) => t.title === 'Bob Own Tray')).toBe(true);
    expect(trays2.some((t) => t.agentId === aliceBot.id)).toBe(false);

    // 3) Evicted Last-Event-ID (> 2000 buffer entries) -> still emits fresh agents + tray snapshots
    const oldBobEvtId = server.bus.publish(
      'tray',
      { trays: [] },
      { ownerUserId: memberB.id },
    );
    for (let i = 0; i < 2050; i++) {
      server.bus.publish('tray', { trays: [] }, { ownerUserId: memberA.id });
    }
    const evictedFrames = await readSseUntil(
      `${server.url}/events?channels=agents,tray`,
      memberBToken,
      { 'Last-Event-ID': oldBobEvtId },
      (frames) => frames.some((f) => f.channel === 'agents') && frames.some((f) => f.channel === 'tray'),
    );
    expect(evictedFrames.some((f) => f.channel === 'agents')).toBe(true);
    const evictedTray = evictedFrames.find((f) => f.channel === 'tray');
    expect(evictedTray).toBeDefined();
    expect(
      (evictedTray!.payload as { trays: Array<{ title: string }> }).trays.some(
        (t) => t.title === 'Bob Own Tray',
      ),
    ).toBe(true);
  });

  it('A2: #oaModalError uses textContent (no innerHTML XSS sink) in Admin UI', async () => {
    const { server } = await setupTwoMemberHost();
    const html = await (await fetch(`${server.url}/admin/`)).text();

    const idx = html.indexOf('function openOAuthOnboardingModal');
    expect(idx).toBeGreaterThan(-1);
    const fnSlice = html.slice(idx, idx + 6500);

    expect(fnSlice).toContain('id="oaModalError"');
    expect(fnSlice).toContain('errEl.textContent = String(msg)');
    expect(fnSlice).not.toContain('errEl.innerHTML');
    expect(fnSlice).not.toContain('oaModalError\').innerHTML');
  });
});
