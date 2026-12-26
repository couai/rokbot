import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HostSseEnvelopeSchema, ModelSummaryResponseSchema } from '@rokbot/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { uuid } from '../src/util/ids.js';

const cleanups: Array<{ server?: HostServer; dir?: string }> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const item = cleanups.pop()!;
    if (item.server) await item.server.stop();
    if (item.dir) fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

async function setupHost(opts: { forceDemoLlm?: boolean; fetchImpl?: FetchLike } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r2-tracka-'));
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
    { deviceName: 'AdminDev', platform: 'desktop', clientDeviceId: 'adm-r2a', username: 'admin', password: 'admin-password-1' },
    server.url,
  );
  const adminUser = server.db.getUserByUsername('admin')!;

  const memberUser = server.auth.createUser({
    username: 'alice',
    displayName: 'Alice',
    password: 'alice-password-1',
    role: 'member',
  });
  const memberLogin = server.auth.login(
    { deviceName: 'AliceDev', platform: 'ios', clientDeviceId: 'mem-r2a', username: 'alice', password: 'alice-password-1' },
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
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: ac.signal,
  });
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
              // ignore non-JSON frame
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

describe('Track A (Round 2 UX Alignment): ActivityInbox, Automations Rerun, voice-call-nudge, ModelSummary OAuth', () => {
  it('A1: produces ActivityInbox items (scheduler, kernel, skills-review), exposes ConnectRPC & REST routes, and keeps SSE strictly owner-scoped', async () => {
    const { server, adminUser, adminToken, memberUser, memberToken } = await setupHost();

    const memberBot = makeAgent(server, {
      id: 'bot-alice',
      ownerUserId: memberUser.id,
      name: 'Alice Bot',
    });
    const adminBot = makeAgent(server, {
      id: 'bot-admin',
      ownerUserId: adminUser.id,
      name: 'Admin Bot',
    });

    const adminSse = await openSseCapture(`${server.url}/events?channels=activity-inbox,box-disk-pressure`, adminToken);
    const memberSse = await openSseCapture(`${server.url}/events?channels=activity-inbox,box-disk-pressure`, memberToken);

    // 1. Skills-review proposal producer (r24-routes.ts) -> creates item for memberUser
    const skillRevRes = await fetch(`${server.url}/local/skills/reviews`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentId: memberBot.id,
        skillName: 'triage-bugs',
        proposedContent: '# Triage\nCheck logs first.',
        reason: 'Needs human review',
      }),
    });
    expect(skillRevRes.status).toBe(201);

    // 2. Kernel subagent completion producer
    const subRes = await server.kernel.runSubagent({
      parentAgentId: memberBot.id,
      conversationAgentId: memberBot.id,
      userId: memberUser.id,
      prompt: 'Summarize status',
      subagentType: 'subagent',
      maxSteps: 1,
    });
    expect(subRes.ok).toBe(true);

    // 3. Scheduler inbound webhook completion producer
    const webhookAuto = server.scheduler.createAutomation(memberBot.id, {
      name: 'GitHub Hook',
      triggerType: 'webhook',
      prompt: 'Process hook payload',
    });
    const cred = server.scheduler.getWebhookCredential(memberBot.id, webhookAuto.id)!;
    const hookRes = await fetch(`${server.url}${cred.url}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cred.secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'push', ref: 'main' }),
    });
    expect(hookRes.status).toBe(200);
    await server.kernel.drainAgent(memberBot.id);

    // 4. Kernel approval-needed producer (tool call requiring auto-review approval)
    const origCheckAutoReview = server.kernel.tools.checkAutoReview.bind(server.kernel.tools);
    const origStream = server.kernel.router.streamWithFallback.bind(server.kernel.router);
    server.kernel.tools.checkAutoReview = () => ({
      required: true,
      blocked: false,
      approvalType: 'auto-review-approval',
      actionSignature: 'sig-bash-1',
      reason: 'Dangerous command requires confirmation',
    });
    server.kernel.router.streamWithFallback = async function* (agId, req, sc, snap) {
      if (agId === memberBot.id) {
        yield {
          event: { type: 'tool-call' as const, call: { id: 'tc-apr-1', name: 'bash', arguments: { command: 'rm -rf /tmp/test' } } },
          candidate: {
            providerId: 'prov-demo',
            profileId: 'prof-demo',
            model: 'rokbot-demo-1',
            effort: 'default' as const,
            contextWindowTokens: 128_000,
            summaryThresholdTokens: 96_000,
            provider: undefined as never,
          },
        };
        return;
      }
      if (agId === adminBot.id) {
        throw new Error('Upstream model timeout');
      }
      yield* origStream(agId, req, sc, snap);
    };
    server.kernel.sendPrompt({
      agentId: memberBot.id,
      userId: memberUser.id,
      clientNonce: uuid(),
      prompt: 'Run command',
    });
    await server.kernel.drainAgent(memberBot.id);

    // 5. Kernel run-error producer for adminBot
    server.kernel.sendPrompt({
      agentId: adminBot.id,
      userId: adminUser.id,
      clientNonce: uuid(),
      prompt: 'Trigger run error',
    });
    await server.kernel.drainAgent(adminBot.id);

    server.kernel.tools.checkAutoReview = origCheckAutoReview;
    server.kernel.router.streamWithFallback = origStream;

    // 5. Scheduler failure producer for adminBot
    const failAuto = server.scheduler.createAutomation(adminBot.id, {
      name: 'Failing Routine',
      triggerType: 'manual',
      prompt: 'Do work',
    });
    const origTrigger = (server.scheduler as unknown as { triggerFn: (a: string, p: string, id: string) => Promise<string | void> }).triggerFn;
    server.scheduler.setTriggerHandler(async (agentId, prompt, autoId) => {
      if (autoId === failAuto.id) throw new Error('Simulated routine failure');
      return origTrigger(agentId, prompt, autoId);
    });
    await expect(server.scheduler.triggerNow(adminBot.id, failAuto.id)).rejects.toThrow('Simulated routine failure');
    server.scheduler.setTriggerHandler(origTrigger);

    // Verify member SSE received member items & parsed against HostSseEnvelopeSchema
    for (let i = 0; i < 40 && memberSse.events.filter((e) => e.channel === 'activity-inbox').length < 3; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const memberActivityEvents = memberSse.events.filter((e) => e.channel === 'activity-inbox');
    expect(memberActivityEvents.length).toBeGreaterThanOrEqual(3);
    for (const ev of memberActivityEvents) {
      expect(HostSseEnvelopeSchema.safeParse(ev).success).toBe(true);
    }

    // CRITICAL SSE PRIVACY CHECK: Admin SSE MUST NOT receive any of Alice's member activity-inbox events!
    await new Promise((r) => setTimeout(r, 60));
    const adminActivityEvents = adminSse.events.filter((e) => e.channel === 'activity-inbox');
    expect(adminActivityEvents.some((e) => (e.payload as { agentId?: string }).agentId === memberBot.id)).toBe(false);
    expect(adminActivityEvents.some((e) => (e.payload as { agentId?: string }).agentId === adminBot.id)).toBe(true);

    await adminSse.close();
    await memberSse.close();

    // REST GET /local/activity-inbox scoping + validation
    const memListRes = await fetch(`${server.url}/local/activity-inbox?status=unread&agentId=${memberBot.id}`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(memListRes.status).toBe(200);
    const memListJson = (await memListRes.json()) as { ok: boolean; items: Array<{ id: string; kind: string; status: string }>; unreadCount: number };
    expect(memListJson.items.some((i) => i.kind === 'skills-review')).toBe(true);
    expect(memListJson.items.some((i) => i.kind === 'subagent-completed')).toBe(true);
    expect(memListJson.items.some((i) => i.kind === 'webhook-completed')).toBe(true);
    expect(memListJson.items.some((i) => i.kind === 'approval-needed')).toBe(true);
    expect(memListJson.unreadCount).toBeGreaterThanOrEqual(4);
    expect(server.db.listActivityInbox(adminUser.id).some((i) => i.kind === 'run-error')).toBe(true);
    expect(server.db.listActivityInbox(adminUser.id).some((i) => i.kind === 'automation-failed')).toBe(true);

    // Invalid status -> 400; cross-user agentId -> 403/404
    expect(
      (await fetch(`${server.url}/local/activity-inbox?status=bogus`, { headers: { Authorization: `Bearer ${memberToken}` } })).status,
    ).toBe(400);
    expect([403, 404]).toContain(
      (await fetch(`${server.url}/local/activity-inbox?agentId=${adminBot.id}`, { headers: { Authorization: `Bearer ${memberToken}` } })).status,
    );

    // Cross-user state change -> 404; invalid state -> 400
    const firstMemItemId = memListJson.items[0]!.id;
    expect(
      (
        await fetch(`${server.url}/local/activity-inbox/${firstMemItemId}/state`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ state: 'resolved' }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(`${server.url}/local/activity-inbox/${firstMemItemId}/state`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ state: 'invalid' }),
        })
      ).status,
    ).toBe(400);

    // ConnectRPC RokBotService/SetRokBotActivityInboxState & MarkAllRokBotActivityInboxRead
    const setStateRes = await fetch(`${server.url}/aiserver.v1.RokBotService/SetRokBotActivityInboxState`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ itemId: firstMemItemId, state: 'resolved', resolution: 'handled' }),
    });
    expect(setStateRes.status).toBe(200);
    const setStateJson = (await setStateRes.json()) as { ok: boolean; item: { status: string; payload: { resolution?: string } } };
    expect(setStateJson.item.status).toBe('resolved');
    expect(setStateJson.item.payload.resolution).toBe('handled');

    const markAllRpcRes = await fetch(`${server.url}/aiserver.v1.RokBotService/MarkAllRokBotActivityInboxRead`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(markAllRpcRes.status).toBe(200);
    expect(((await markAllRpcRes.json()) as { updated: number }).updated).toBeGreaterThanOrEqual(2);

    // ConnectRPC ActivityInboxService/ListActivityInbox & RokBotService/ListRokBotActivityInbox
    const listRpcRes = await fetch(`${server.url}/aiserver.v1.RokBotService/ListRokBotActivityInbox`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ unreadOnly: true }),
    });
    expect(listRpcRes.status).toBe(200);
    expect(((await listRpcRes.json()) as { unreadCount: number }).unreadCount).toBe(0);

    // Set one back to unread via REST and mark read-all via REST
    const reopenRes = await fetch(`${server.url}/local/activity-inbox/${firstMemItemId}/state`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: 'unread' }),
    });
    expect(reopenRes.status).toBe(200);
    expect(((await reopenRes.json()) as { item: { status: string } }).item.status).toBe('unread');

    const restReadAllRes = await fetch(`${server.url}/local/activity-inbox/read-all`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(restReadAllRes.status).toBe(200);
    expect(((await restReadAllRes.json()) as { updated: number }).updated).toBe(1);
  });

  it('A2: supports AutomationsService/RerunFromCard without agentId and captures assistant output_preview (<=240 chars)', async () => {
    const longReply = `Automation summary: ${'A'.repeat(280)}`;
    const fetchMock: FetchLike = async () =>
      new Response(
        `data: {"id":"1","choices":[{"delta":{"content":${JSON.stringify(longReply)}}}]}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );

    const { server, adminUser, adminToken, memberToken } = await setupHost({ forceDemoLlm: false, fetchImpl: fetchMock });

    server.db.mutateModelConfig(() => ({
      config: {
        version: 1,
        providers: [
          { id: 'prov-a2', name: 'A2 Provider', apiFormat: 'openai', baseUrl: 'https://a2.example.com/v1', apiKey: 'sk-a2' },
        ],
        profiles: [
          { id: 'prof-a2', name: 'A2 Profile', providerId: 'prov-a2', model: 'gpt-a2', efforts: ['default'] },
        ],
        defaultRoute: { profileId: 'prof-a2', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
    }));
    server.kernel.router.reloadFromDb();

    const bot = makeAgent(server, { id: 'bot-a2', ownerUserId: adminUser.id, name: 'Routine Bot' });
    const auto = server.scheduler.createAutomation(bot.id, {
      name: 'Daily Digest',
      triggerType: 'manual',
      prompt: 'Generate daily digest',
    });

    // Cross-user member rejected with 403/404
    const forbidRes = await fetch(`${server.url}/aiserver.v1.AutomationsService/RerunFromCard`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ automationId: auto.id }),
    });
    expect([403, 404]).toContain(forbidRes.status);

    // Missing automation -> 404
    const notFoundRes = await fetch(`${server.url}/aiserver.v1.AutomationsService/RerunFromCard`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ automationId: 'auto-missing' }),
    });
    expect(notFoundRes.status).toBe(404);

    // Authorized RerunFromCard passing only automationId succeeds and populates output_preview <= 240 chars
    const rerunRes = await fetch(`${server.url}/aiserver.v1.AutomationsService/RerunFromCard`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ automationId: auto.id }),
    });
    expect(rerunRes.status).toBe(200);
    const rerunJson = (await rerunRes.json()) as { ok: boolean; automationId: string; agentId: string; triggered: boolean };
    expect(rerunJson).toEqual({ ok: true, id: auto.id, automationId: auto.id, agentId: bot.id, triggered: true });

    const runsRes = await fetch(`${server.url}/local/automations/${auto.id}/runs`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(runsRes.status).toBe(200);
    const runsJson = (await runsRes.json()) as { runs: Array<{ trigger: string; status: string; outputPreview: string }> };
    expect(runsJson.runs.length).toBeGreaterThanOrEqual(1);
    expect(runsJson.runs[0]!.trigger).toBe('rerun');
    expect(runsJson.runs[0]!.status).toBe('succeeded');
    expect(runsJson.runs[0]!.outputPreview.startsWith('Automation summary:')).toBe(true);
    expect(runsJson.runs[0]!.outputPreview.length).toBeLessThanOrEqual(240);
  });

  it('A3: emits voice-call-nudge on POST /local/agents/:id/voice-nudge and on voice transfer, enforcing group/access/bounds', async () => {
    const { server, memberUser, memberToken, adminToken } = await setupHost();
    const bot1 = makeAgent(server, { id: 'bot-v1', ownerUserId: memberUser.id, name: 'Voice One' });
    const bot2 = makeAgent(server, { id: 'bot-v2', ownerUserId: memberUser.id, name: 'Voice Two' });
    const grp = makeAgent(server, {
      id: 'grp-v',
      ownerUserId: memberUser.id,
      name: 'Voice Group',
      isGroup: true,
      groupMemberAgentIds: [bot1.id, bot2.id],
    });

    const memberSse = await openSseCapture(`${server.url}/events?channels=voice-call-nudge,box-disk-pressure`, memberToken);
    const adminSse = await openSseCapture(`${server.url}/events?channels=voice-call-nudge,box-disk-pressure`, adminToken);

    // Group agent -> 400
    expect(
      (
        await fetch(`${server.url}/local/agents/${grp.id}/voice-nudge`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: 'join' }),
        })
      ).status,
    ).toBe(400);

    // Overlong reason -> 400
    expect(
      (
        await fetch(`${server.url}/local/agents/${bot1.id}/voice-nudge`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: 'x'.repeat(121) }),
        })
      ).status,
    ).toBe(400);

    // Direct voice-nudge endpoint
    const nudgeRes = await fetch(`${server.url}/local/agents/${bot1.id}/voice-nudge`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ callId: 'call-99', reason: 'ready', label: 'Join Voice One' }),
    });
    expect(nudgeRes.status).toBe(200);

    // Voice transfer also emits voice-call-nudge
    server.voice.transferActiveCall({
      callId: 'call-100',
      fromAgentId: bot1.id,
      toAgentId: bot2.id,
      userId: memberUser.id,
      reason: 'Specialist needed',
    });

    for (let i = 0; i < 40 && memberSse.events.filter((e) => e.channel === 'voice-call-nudge').length < 2; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const nudges = memberSse.events.filter((e) => e.channel === 'voice-call-nudge');
    expect(nudges.length).toBe(2);
    for (const n of nudges) {
      expect(HostSseEnvelopeSchema.safeParse(n).success).toBe(true);
    }
    expect(nudges[0]!.payload).toMatchObject({ agentId: bot1.id, callId: 'call-99', reason: 'ready', label: 'Join Voice One' });
    expect(nudges[1]!.payload).toMatchObject({ agentId: bot2.id, callId: 'call-100', reason: 'transfer' });

    await adminSse.close();
    await memberSse.close();
  });

  it('A4: projects redacted accountLabel, oauthStatus, and oauthExpiresAtMs onto GET /local/model/summary profiles', async () => {
    const fetchMock: FetchLike = async (url) => {
      if (String(url) === 'https://auth.openai.com/oauth/token') {
        return new Response(
          JSON.stringify({
            access_token: 'secret-access-should-not-leak',
            refresh_token: 'secret-refresh-should-not-leak',
            expires_in: 7200,
            email: 'alex@rokbot.dev',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`unexpected fetch: ${String(url)}`);
    };

    const { server, adminUser, adminToken, memberToken } = await setupHost({ forceDemoLlm: false, fetchImpl: fetchMock });

    const started = await server.modelOAuth.startSession({
      oauthProviderId: 'openai-codex',
      adminUserId: adminUser.id,
      origin: server.url,
    });
    const completed = await server.modelOAuth.completeCallbackOrManual({
      state: String(started.state),
      code: `authcode#${String(started.state)}`,
      adminUserId: adminUser.id,
    });

    // Privacy: member does NOT receive admin's OAuth email/accountLabel
    const memSummaryRes = await fetch(`${server.url}/local/model/summary`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(memSummaryRes.status).toBe(200);
    const memRawText = await memSummaryRes.text();
    expect(memRawText).not.toContain('secret-access-should-not-leak');
    expect(memRawText).not.toContain('secret-refresh-should-not-leak');
    expect(memRawText).not.toContain('alex@rokbot.dev');

    // Admin sees redacted accountLabel, oauthStatus, and oauthExpiresAtMs
    const summaryRes = await fetch(`${server.url}/local/model/summary`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(summaryRes.status).toBe(200);
    const rawText = await summaryRes.text();
    expect(rawText).not.toContain('secret-access-should-not-leak');
    expect(rawText).not.toContain('secret-refresh-should-not-leak');

    const parsed = ModelSummaryResponseSchema.safeParse(JSON.parse(rawText));
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;

    const oauthProf = parsed.data.profiles.find((p) => p.providerId === completed.providerId);
    expect(oauthProf).toBeDefined();
    expect(oauthProf!.authType).toBe('oauth');
    expect(oauthProf!.accountLabel).toBe('alex@rokbot.dev');
    expect(oauthProf!.oauthStatus).toBe('connected');
    expect(typeof oauthProf!.oauthExpiresAtMs).toBe('number');
  });
});
