import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HostSseEnvelopeSchema } from '@rokbot/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<{ server?: HostServer; dir?: string }> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const item = cleanups.pop()!;
    if (item.server) await item.server.stop();
    if (item.dir) fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

async function setupMultiUserHost(opts: { forceDemoLlm?: boolean; fetchImpl?: FetchLike } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-chal-r2-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: opts.forceDemoLlm ?? true,
    fetchImpl: opts.fetchImpl,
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
    { deviceName: 'AdminDev', platform: 'desktop', clientDeviceId: 'adm-chal-r2', username: 'admin', password: 'admin-password-1' },
    server.url,
  );
  const adminUser = server.db.getUserByUsername('admin')!;

  const memberA = server.auth.createUser({
    username: 'memberA',
    displayName: 'Member A',
    password: 'memberA-password-1',
    role: 'member',
  });
  const memberALogin = server.auth.login(
    { deviceName: 'MemADev', platform: 'web', clientDeviceId: 'mema-chal-r2', username: 'memberA', password: 'memberA-password-1' },
    server.url,
  );

  const memberB = server.auth.createUser({
    username: 'memberB',
    displayName: 'Member B',
    password: 'memberB-password-1',
    role: 'member',
  });
  const memberBLogin = server.auth.login(
    { deviceName: 'MemBDev', platform: 'ios', clientDeviceId: 'memb-chal-r2', username: 'memberB', password: 'memberB-password-1' },
    server.url,
  );

  return {
    server,
    adminUser,
    adminToken: adminLogin.token,
    memberA,
    memberAToken: memberALogin.token,
    memberB,
    memberBToken: memberBLogin.token,
  };
}

function makeAgent(
  server: HostServer,
  opts: { id: string; ownerUserId: string; name: string; isGroup?: boolean; groupMemberAgentIds?: string[] },
) {
  const now = Date.now();
  server.db.insertAgent({
    id: opts.id,
    ownerUserId: opts.ownerUserId,
    name: opts.name,
    title: opts.name,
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
    isGroup: Boolean(opts.isGroup),
    ...(opts.groupMemberAgentIds ? { groupMemberAgentIds: opts.groupMemberAgentIds } : {}),
    voice: {},
    createdAtMs: now,
    updatedAtMs: now,
  });
  return server.db.getAgentRecord(opts.id)!;
}

async function openSseCapture(url: string, token: string, extraHeaders: Record<string, string> = {}) {
  const ac = new AbortController();
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, ...extraHeaders },
    signal: ac.signal,
  });
  expect(res.status).toBe(200);
  const events: Array<{ id?: string; channel: string; payload: unknown }> = [];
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
          let id: string | undefined;
          let dataRaw = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('id:')) id = line.slice(3).trim();
            if (line.startsWith('data:')) dataRaw += line.slice(5).trim();
          }
          if (dataRaw) {
            try {
              const parsed = JSON.parse(dataRaw) as { channel?: string; payload?: unknown };
              if (parsed && typeof parsed.channel === 'string') {
                events.push({ id, channel: parsed.channel, payload: parsed.payload });
              }
            } catch {
              // ignore non-JSON frames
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

describe('Challenger R2 Host Probes: ActivityInbox Isolation, RerunFromCard Bounds, voice-call-nudge Validation', () => {
  it('Probe 1: enforces strict ActivityInbox cross-user & admin SSE isolation (live + Last-Event-ID replay), 404/403/400 contracts', async () => {
    const { server, adminToken, memberA, memberAToken, memberBToken } = await setupMultiUserHost();

    const botA = makeAgent(server, { id: 'bot-mem-a', ownerUserId: memberA.id, name: 'Bot A' });
    const botB = makeAgent(server, { id: 'bot-mem-b', ownerUserId: server.db.getUserByUsername('memberB')!.id, name: 'Bot B' });

    const adminSse = await openSseCapture(`${server.url}/events?channels=activity-inbox,box-disk-pressure`, adminToken);
    const memberBSse = await openSseCapture(`${server.url}/events?channels=activity-inbox,box-disk-pressure`, memberBToken);
    const memberASse = await openSseCapture(`${server.url}/events?channels=activity-inbox,box-disk-pressure`, memberAToken);

    const adminAnchorId = adminSse.events.find((e) => e.channel === 'box-disk-pressure')?.id;
    const memberBAnchorId = memberBSse.events.find((e) => e.channel === 'box-disk-pressure')?.id;
    expect(adminAnchorId).toBeTruthy();
    expect(memberBAnchorId).toBeTruthy();

    // Create skills-review activity item for memberA
    const reviewRes = await fetch(`${server.url}/local/skills/reviews`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentId: botA.id,
        skillName: 'private-skill',
        proposedContent: '# Private',
        reason: 'Confidential review',
      }),
    });
    expect(reviewRes.status).toBe(201);

    // Wait for memberA SSE to receive the activity-inbox event
    for (let i = 0; i < 40 && memberASse.events.filter((e) => e.channel === 'activity-inbox').length < 1; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(memberASse.events.filter((e) => e.channel === 'activity-inbox').length).toBeGreaterThanOrEqual(1);

    // Neither admin nor memberB receives memberA's activity-inbox event live
    await new Promise((r) => setTimeout(r, 60));
    expect(adminSse.events.filter((e) => e.channel === 'activity-inbox')).toHaveLength(0);
    expect(memberBSse.events.filter((e) => e.channel === 'activity-inbox')).toHaveLength(0);

    await adminSse.close();
    await memberBSse.close();
    await memberASse.close();

    // Last-Event-ID replay MUST also filter out memberA's activity-inbox events for admin & memberB
    const adminReplay = await openSseCapture(
      `${server.url}/events?channels=activity-inbox,box-disk-pressure`,
      adminToken,
      { 'Last-Event-ID': adminAnchorId! },
    );
    const memberBReplay = await openSseCapture(
      `${server.url}/events?channels=activity-inbox,box-disk-pressure`,
      memberBToken,
      { 'Last-Event-ID': memberBAnchorId! },
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(adminReplay.events.filter((e) => e.channel === 'activity-inbox')).toHaveLength(0);
    expect(memberBReplay.events.filter((e) => e.channel === 'activity-inbox')).toHaveLength(0);
    await adminReplay.close();
    await memberBReplay.close();

    // Fetch memberA's item ID
    const memAList = (await (
      await fetch(`${server.url}/local/activity-inbox`, {
        headers: { Authorization: `Bearer ${memberAToken}` },
      })
    ).json()) as { items: Array<{ id: string }>; unreadCount: number };
    expect(memAList.items.length).toBeGreaterThanOrEqual(1);
    const itemAId = memAList.items[0]!.id;

    // memberB gets empty list (never sees memberA's items)
    const memBList = (await (
      await fetch(`${server.url}/local/activity-inbox`, {
        headers: { Authorization: `Bearer ${memberBToken}` },
      })
    ).json()) as { items: Array<{ id: string }>; unreadCount: number };
    expect(memBList.items).toHaveLength(0);
    expect(memBList.unreadCount).toBe(0);

    // memberB ?agentId=botA enforces assertAgentAccess -> 403 or 404
    const crossAgentRest = await fetch(`${server.url}/local/activity-inbox?agentId=${botA.id}`, {
      headers: { Authorization: `Bearer ${memberBToken}` },
    });
    expect([403, 404]).toContain(crossAgentRest.status);

    const crossAgentRpc = await fetch(`${server.url}/aiserver.v1.RokBotService/ListRokBotActivityInbox`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberBToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: botA.id }),
    });
    expect([403, 404]).toContain(crossAgentRpc.status);

    // memberB & admin get 404 on POST /local/activity-inbox/:id/state for memberA's item
    for (const tok of [memberBToken, adminToken]) {
      const stateRes = await fetch(`${server.url}/local/activity-inbox/${itemAId}/state`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: 'resolved' }),
      });
      expect(stateRes.status).toBe(404);

      const rpcStateRes = await fetch(`${server.url}/aiserver.v1.ActivityInboxService/SetActivityInboxState`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ itemId: itemAId, state: 'read' }),
      });
      expect(rpcStateRes.status).toBe(404);
    }

    // memberB read-all does NOT mark memberA's item read
    const readAllB = await fetch(`${server.url}/local/activity-inbox/read-all`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberBToken}` },
    });
    expect(readAllB.status).toBe(200);
    expect(((await readAllB.json()) as { updated: number }).updated).toBe(0);

    const memAListAfter = (await (
      await fetch(`${server.url}/local/activity-inbox?status=unread`, {
        headers: { Authorization: `Bearer ${memberAToken}` },
      })
    ).json()) as { items: Array<{ id: string }>; unreadCount: number };
    expect(memAListAfter.unreadCount).toBeGreaterThanOrEqual(1);

    // Invalid status & state return 400
    expect(
      (await fetch(`${server.url}/local/activity-inbox?status=unknown_filter`, {
        headers: { Authorization: `Bearer ${memberAToken}` },
      })).status,
    ).toBe(400);

    for (const badState of ['', 'pending', 'deleted', 123]) {
      const badRes = await fetch(`${server.url}/local/activity-inbox/${itemAId}/state`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${memberAToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: badState }),
      });
      expect(badRes.status).toBe(400);
    }

    // Clean check on botB
    expect(
      (await fetch(`${server.url}/local/activity-inbox?agentId=${botB.id}`, {
        headers: { Authorization: `Bearer ${memberBToken}` },
      })).status,
    ).toBe(200);
  });

  it('Probe 2: AutomationsService/RerunFromCard auth/404/400 and output_preview <= 240 chars with whitespace normalization', async () => {
    const longReply = `Start\n\n${'Line\t'.repeat(80)}End`;
    const fetchMock: FetchLike = async () =>
      new Response(
        `data: {"id":"1","choices":[{"delta":{"content":${JSON.stringify(longReply)}}}]}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );

    const { server, memberA, memberAToken, memberBToken } = await setupMultiUserHost({
      forceDemoLlm: false,
      fetchImpl: fetchMock,
    });

    server.db.mutateModelConfig(() => ({
      config: {
        version: 1,
        providers: [
          { id: 'prov-c', name: 'C Provider', apiFormat: 'openai', baseUrl: 'https://c.example.com/v1', apiKey: 'sk-c' },
        ],
        profiles: [
          { id: 'prof-c', name: 'C Profile', providerId: 'prov-c', model: 'gpt-c', efforts: ['default'] },
        ],
        defaultRoute: { profileId: 'prof-c', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
    }));
    server.kernel.router.reloadFromDb();

    const botA = makeAgent(server, { id: 'bot-rerun-a', ownerUserId: memberA.id, name: 'Bot Rerun A' });
    const autoA = server.scheduler.createAutomation(botA.id, {
      name: 'Long Output Routine',
      triggerType: 'manual',
      prompt: 'Emit long output',
    });

    // Empty payload -> 400
    expect(
      (
        await fetch(`${server.url}/aiserver.v1.AutomationsService/RerunFromCard`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${memberAToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(400);

    // Missing automation -> 404
    expect(
      (
        await fetch(`${server.url}/aiserver.v1.AutomationsService/RerunFromCard`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${memberAToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ automationId: 'nonexistent-auto' }),
        })
      ).status,
    ).toBe(404);

    // Unauthorized memberB -> 403 or 404
    expect([403, 404]).toContain(
      (
        await fetch(`${server.url}/aiserver.v1.AutomationsService/RerunFromCard`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${memberBToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ automationId: autoA.id }),
        })
      ).status,
    );

    // Authorized rerun -> 200 and outputPreview <= 240 chars with collapsed whitespace
    const okRes = await fetch(`${server.url}/aiserver.v1.AutomationsService/RerunFromCard`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ automationId: autoA.id }),
    });
    expect(okRes.status).toBe(200);

    const runsJson = (await (
      await fetch(`${server.url}/local/automations/${autoA.id}/runs`, {
        headers: { Authorization: `Bearer ${memberAToken}` },
      })
    ).json()) as { runs: Array<{ outputPreview: string; trigger: string; status: string }> };
    expect(runsJson.runs.length).toBeGreaterThanOrEqual(1);
    const latest = runsJson.runs[0]!;
    expect(latest.status).toBe('succeeded');
    expect(latest.trigger).toBe('rerun');
    expect(latest.outputPreview.length).toBeGreaterThan(0);
    expect(latest.outputPreview.length).toBeLessThanOrEqual(240);
    expect(latest.outputPreview).not.toMatch(/[\r\n\t]/);
  });

  it('Probe 3: voice-call-nudge rejects group agents (400), cross-user (403), oversized/malformed fields (400)', async () => {
    const { server, memberA, memberAToken, memberBToken } = await setupMultiUserHost();
    const botA = makeAgent(server, { id: 'bot-nudge-a', ownerUserId: memberA.id, name: 'Bot Nudge A' });
    const grpA = makeAgent(server, {
      id: 'grp-nudge-a',
      ownerUserId: memberA.id,
      name: 'Group Nudge A',
      isGroup: true,
      groupMemberAgentIds: [botA.id],
    });

    // Group agent -> 400
    expect(
      (
        await fetch(`${server.url}/local/agents/${grpA.id}/voice-nudge`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${memberAToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: 'join' }),
        })
      ).status,
    ).toBe(400);

    // Cross-user memberB -> 403 or 404
    expect([403, 404]).toContain(
      (
        await fetch(`${server.url}/local/agents/${botA.id}/voice-nudge`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${memberBToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: 'join' }),
        })
      ).status,
    );

    // Oversized reason / label / callId & non-string label / callId -> 400
    for (const payload of [
      { reason: 'r'.repeat(121) },
      { label: 'l'.repeat(121) },
      { callId: 'c'.repeat(129) },
      { label: 12345 },
      { callId: { bad: true } },
    ]) {
      const res = await fetch(`${server.url}/local/agents/${botA.id}/voice-nudge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${memberAToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(400);
    }

    // Boundary max length (120 chars reason & label) succeeds and validates against HostSseEnvelopeSchema
    const sse = await openSseCapture(`${server.url}/events?channels=voice-call-nudge,box-disk-pressure`, memberAToken);
    const maxRes = await fetch(`${server.url}/local/agents/${botA.id}/voice-nudge`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'r'.repeat(120), label: 'l'.repeat(120), callId: 'c'.repeat(128) }),
    });
    expect(maxRes.status).toBe(200);
    for (let i = 0; i < 40 && sse.events.filter((e) => e.channel === 'voice-call-nudge').length < 1; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const nudgeEvts = sse.events.filter((e) => e.channel === 'voice-call-nudge');
    expect(nudgeEvts).toHaveLength(1);
    expect(HostSseEnvelopeSchema.safeParse(nudgeEvts[0]).success).toBe(true);
    await sse.close();
  });
});
