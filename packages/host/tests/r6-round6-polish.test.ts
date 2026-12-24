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

async function setupHost() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r6-polish-'));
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
    { deviceName: 'AdminMac', platform: 'desktop', clientDeviceId: 'adm-r6', username: 'admin', password: 'admin-password-1' },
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
    { deviceName: 'BobPhone', platform: 'ios', clientDeviceId: 'mem-r6', username: 'bob', password: 'bob-password-1' },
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

async function readSseUntil(
  url: string,
  token: string,
  headers: Record<string, string>,
  stopPredicate: (frames: Array<{ id?: string; channel: string; payload: unknown }>) => boolean,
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
  const deadline = Date.now() + 2000;
  try {
    while (Date.now() < deadline && !stopPredicate(frames)) {
      const readPromise = reader.read();
      const timeoutPromise = new Promise<{ done: true; value: undefined }>((resolve) =>
        setTimeout(() => resolve({ done: true, value: undefined }), 250),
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
              // ignore heartbeat/comment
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

describe('Round 6 Polish (Track A)', () => {
  it('A1: GroupOrchestrator supports @everyone/@all/@所有人 routing, prioritizes explicit @BotName mentions, caps at 8, and prevents follow-up loops', async () => {
    const { server, adminUser } = await setupHost();
    const orch = new GroupOrchestrator(server.db);
    expect(MAX_GROUP_INITIAL_SPEAKERS).toBe(8);

    const group = makeAgent(server, { id: 'grp-1', ownerUserId: adminUser.id, name: 'Council', isGroup: true });
    const members: AgentRecord[] = [];
    for (let i = 1; i <= 10; i++) {
      members.push(makeAgent(server, { id: `m-${i}`, ownerUserId: adminUser.id, name: `Bot${i}` }));
    }
    server.db.setGroupMembers(group.id, members.map((m) => m.id));

    // Default without @everyone still caps at 3
    const defaultPick = orch.selectInitialSpeakers(group, 'Hello team, thoughts?');
    expect(defaultPick.map((m) => m.name)).toEqual(['Bot1', 'Bot2', 'Bot3']);

    // Email address with @everyone.com must NOT trigger broadcast
    const emailPick = orch.selectInitialSpeakers(group, 'Contact foo@everyone.com please');
    expect(emailPick.map((m) => m.name)).toEqual(['Bot1', 'Bot2', 'Bot3']);

    // @everyone prioritizes explicit @Bot9 first, then fills remaining up to 8
    const everyonePick = orch.selectInitialSpeakers(group, 'Hey @Bot9 and @everyone, weigh in!');
    expect(everyonePick).toHaveLength(8);
    expect(everyonePick[0]!.name).toBe('Bot9');
    expect(everyonePick.slice(1).map((m) => m.name)).toEqual(['Bot1', 'Bot2', 'Bot3', 'Bot4', 'Bot5', 'Bot6', 'Bot7']);

    // @所有人 and @all also match cleanly with Chinese punctuation
    const zhPick = orch.selectInitialSpeakers(group, '请@所有人，发表意见');
    expect(zhPick).toHaveLength(8);
    const allPick = orch.selectInitialSpeakers(group, '@all check this');
    expect(allPick).toHaveLength(8);

    // extractFollowUpMentions must NOT expand @everyone / @all / @所有人
    const followUps = orch.extractFollowUpMentions(
      group,
      'm-1',
      '@everyone @all @所有人 please loop forever',
      new Set(['m-1']),
      0,
    );
    expect(followUps).toEqual([]);
  });

  it('A2: Admin UI exposes #oaModalError via textContent and SSE Last-Event-ID enforces anchor visibility + emits fresh tray snapshot', async () => {
    const { server, adminUser, memberUser, memberToken } = await setupHost();

    // 1. Admin UI OAuth modal includes #oaModalError populated via textContent
    const html = await (await fetch(`${server.url}/admin/`)).text();
    expect(html).toContain('id="oaModalError"');
    expect(html).toContain('errEl.textContent');

    // 2. Seed a user-scoped tray item for Bob (memberUser)
    const bobBot = makeAgent(server, { id: 'bob-bot-1', ownerUserId: memberUser.id, name: 'BobBot' });
    server.db.addTray({
      userId: memberUser.id,
      agentId: bobBot.id,
      category: 'system',
      title: 'Finished Job',
      body: 'Done',
    });

    // Publish a private admin event so its ID is in the SSE buffer, invisible to Bob
    const adminPrivateEventId = server.bus.publish(
      'activity-inbox',
      { id: 'secret-adm-item', title: 'Admin Secret' },
      { ownerUserId: adminUser.id },
    );

    // Reconnect as Bob with Last-Event-ID pointing to admin's private event -> must NOT anchor; must emit agents + tray snapshots
    const crossUserFrames = await readSseUntil(
      `${server.url}/events?channels=agents,tray,activity-inbox`,
      memberToken,
      { 'Last-Event-ID': adminPrivateEventId },
      (frames) => frames.some((f) => f.channel === 'agents') && frames.some((f) => f.channel === 'tray'),
    );

    expect(crossUserFrames.some((f) => f.channel === 'activity-inbox')).toBe(false);
    expect(crossUserFrames.some((f) => f.channel === 'agents')).toBe(true);
    const trayFrame = crossUserFrames.find((f) => f.channel === 'tray');
    expect(trayFrame).toBeDefined();
    const trayPayload = trayFrame!.payload as { trays: Array<{ agentId: string; title: string }> };
    expect(trayPayload.trays.some((t) => t.agentId === bobBot.id && t.title === 'Finished Job')).toBe(true);

    // Reconnect with unknown/evicted Last-Event-ID -> also emits both agents + tray snapshots
    const unknownFrames = await readSseUntil(
      `${server.url}/events?channels=agents,tray`,
      memberToken,
      { 'Last-Event-ID': 'evicted-id-999' },
      (frames) => frames.some((f) => f.channel === 'agents') && frames.some((f) => f.channel === 'tray'),
    );
    expect(unknownFrames.some((f) => f.channel === 'agents')).toBe(true);
    expect(unknownFrames.some((f) => f.channel === 'tray')).toBe(true);
  });
});
