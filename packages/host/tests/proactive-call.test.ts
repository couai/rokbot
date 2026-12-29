import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { HostSseEnvelopeSchema } from '@rokbot/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { resolveEffectiveProactiveCallEnabled, resolveEffectiveSessionCallEnabled } from '../src/kernel/proactive.js';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { clearExternalServiceConfigCache } from '../src/server/external-services.js';
import { buildDefaultIncomingOpeningLine } from '../src/server/voice/incoming-calls.js';

const cleanups: Array<{ server?: HostServer; dir?: string }> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const item = cleanups.pop()!;
    if (item.server) await item.server.stop();
    if (item.dir) fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

async function setupHost(opts?: { fetchImpl?: FetchLike; forceDemoLlm?: boolean }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-proactive-call-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: opts?.forceDemoLlm ?? true,
    fetchImpl: opts?.fetchImpl,
  });
  await server.start(false);
  cleanups.push({ server, dir });

  const setupRes = await fetch(`${server.url}/admin/api/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', displayName: 'Admin', password: 'admin-password-1' }),
  });
  expect(setupRes.status).toBe(201);

  const login = server.auth.login(
    { deviceName: 'TestDev', platform: 'desktop', clientDeviceId: 'dev-pc-1', username: 'admin', password: 'admin-password-1' },
    server.url,
  );
  const user = server.db.getUserByUsername('admin')!;
  const now = Date.now();
  server.db.insertAgent({
    id: 'bot-nova',
    ownerUserId: user.id,
    name: 'Nova',
    title: 'Assistant',
    description: '',
    role: 'assistant',
    avatarPath: null,
    avatarVersion: 1,
    avatarShape: 'orb',
    avatarColor: '#3B82F6',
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
  server.db.insertAgent({
    id: 'grp-team',
    ownerUserId: user.id,
    name: 'Team Group',
    title: 'Team Group',
    description: '',
    role: 'assistant',
    avatarPath: null,
    avatarVersion: 1,
    avatarShape: 'circle',
    avatarColor: '#6366F1',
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
    isGroup: true,
    groupMemberAgentIds: ['bot-nova'],
    voice: {},
    createdAtMs: now,
    updatedAtMs: now,
  });
  const bot = server.db.getAgentRecord('bot-nova')!;
  const group = server.db.getAgentRecord('grp-team')!;

  return { server, user, token: login.token, bot, group };
}

async function openSseCapture(url: string, token: string) {
  const ac = new AbortController();
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: ac.signal,
  });
  expect(res.status).toBe(200);
  const events: Array<{ channel: string; payload: Record<string, unknown> }> = [];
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
            const parsed = JSON.parse(dataRaw);
            const env = HostSseEnvelopeSchema.parse(parsed);
            events.push({ channel: env.channel, payload: env.payload as Record<string, unknown> });
          }
        }
      }
    } catch {
      // closed
    }
  })();
  return {
    events,
    close: async () => {
      ac.abort();
      await pump;
    },
  };
}

async function startMockOpenAi(
  handler: (body: { messages: Array<{ role: string; content?: unknown }>; tools?: Array<{ function?: { name?: string } }> }, callIndex: number) => {
    text?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  },
) {
  const bodies: Array<{ messages: Array<{ role: string; content?: unknown }>; tools?: Array<{ function?: { name?: string } }> }> = [];
  let callIndex = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += String(chunk);
    });
    req.on('end', () => {
      const parsed = JSON.parse(raw || '{}') as {
        messages: Array<{ role: string; content?: unknown }>;
        tools?: Array<{ function?: { name?: string } }>;
      };
      bodies.push(parsed);
      const reply = handler(parsed, callIndex++);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const emit = (delta: Record<string, unknown>, finishReason: string | null = null) => {
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-${callIndex}`,
            object: 'chat.completion.chunk',
            model: 'mock-model',
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`,
        );
      };
      if (reply.text) emit({ role: 'assistant', content: reply.text });
      if (reply.toolCalls?.length) {
        emit({
          role: 'assistant',
          tool_calls: reply.toolCalls.map((tc, index) => ({
            index,
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
          })),
        });
        emit({}, 'tool_calls');
      } else {
        emit({}, 'stop');
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    bodies,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('Proactive & In-Session Bot Calls', () => {
  it('defaults background proactive calls to OFF while allowing CallUser in interactive 1:1 sessions', async () => {
    const { server, user, token, bot, group } = await setupHost();

    // 1. Default global settings must have proactiveCallEnabled: false
    const settingsRes = await fetch(`${server.url}/local/proactive/settings`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(settingsRes.status).toBe(200);
    const settingsJson = (await settingsRes.json()) as {
      settings: { defaults: { proactiveCallEnabled: boolean } };
      bots: Array<{ agentId: string; effective: { proactiveCallEnabled: boolean } }>;
    };
    expect(settingsJson.settings.defaults.proactiveCallEnabled).toBe(false);
    expect(settingsJson.bots.find((b) => b.agentId === bot.id)?.effective.proactiveCallEnabled).toBe(false);
    expect(resolveEffectiveProactiveCallEnabled(server.db, bot.id, user.id)).toBe(false);
    expect(resolveEffectiveSessionCallEnabled(server.db, bot.id, user.id)).toBe(true);
    expect(resolveEffectiveSessionCallEnabled(server.db, group.id, user.id)).toBe(false);

    // 2. Interactive 1:1 tool specs include CallUser by default; ToolLookupCache isolates proactiveTurn: true
    const toolsInteractive = server.kernel.tools.getToolsForAgent(bot.id, { userId: user.id });
    expect(toolsInteractive.some((t) => t.name === 'CallUser')).toBe(true);
    const toolsProactiveOff = server.kernel.tools.getToolsForAgent(bot.id, { userId: user.id, proactiveTurn: true });
    expect(toolsProactiveOff.some((t) => t.name === 'CallUser')).toBe(false);
    // Repeated interactive lookup still hits interactive scope (not polluted by proactive cached entry)
    expect(server.kernel.tools.getToolsForAgent(bot.id, { userId: user.id }).some((t) => t.name === 'CallUser')).toBe(true);
    // Group chats never expose CallUser in either mode
    expect(server.kernel.tools.getToolsForAgent(group.id, { userId: user.id }).some((t) => t.name === 'CallUser')).toBe(false);
    expect(server.kernel.tools.getToolsForAgent(group.id, { userId: user.id, proactiveTurn: true }).some((t) => t.name === 'CallUser')).toBe(false);

    // 3. Proactive execution is strictly blocked when OFF; interactive execution succeeds with fallback reason and no proactive_history
    const execProactiveOff = await server.kernel.tools.execute(
      bot.id,
      user.id,
      'CallUser',
      { reason: 'check in' },
      { proactiveTurn: true },
    );
    expect(execProactiveOff.isError).toBe(true);
    expect(String((execProactiveOff.output as { error?: string }).error ?? '')).toContain('Proactive Bot calls are disabled');

    const execSession = await server.kernel.tools.execute(bot.id, user.id, 'CallUser', {
      openingLine: '喂，想我了吗？',
    });
    expect(execSession.isError).toBeFalsy();
    const sessionOut = execSession.output as { callId: string; status: string; reason: string; note?: string };
    expect(sessionOut.status).toBe('ringing');
    expect(sessionOut.reason).toBe('喂，想我了吗？');
    expect(sessionOut.note).toContain('ringing');
    expect(server.db.getJsonScope<unknown[]>(`proactive_history:${user.id}`, [])).toHaveLength(0);
    // Clean up ringing call before next checks
    await fetch(`${server.url}/local/voice/incoming/${sessionOut.callId}/respond`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'decline' }),
    });

    // 4. Non-test API endpoint returns 403 when global proactiveCallEnabled is OFF
    const apiOff = await fetch(`${server.url}/local/agents/${bot.id}/proactive-call`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'urgent check' }),
    });
    expect(apiOff.status).toBe(403);

    // 5. Enable globally -> CallUser exposed for proactive turns too, logs proactive_history, still NEVER for group
    const putRes = await fetch(`${server.url}/local/proactive/settings`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaults: { proactiveCallEnabled: true } }),
    });
    expect(putRes.status).toBe(200);
    expect(server.kernel.tools.getToolsForAgent(bot.id, { userId: user.id, proactiveTurn: true }).some((t) => t.name === 'CallUser')).toBe(true);
    expect(server.kernel.tools.getToolsForAgent(group.id, { userId: user.id, proactiveTurn: true }).some((t) => t.name === 'CallUser')).toBe(false);

    const execProactiveOn = await server.kernel.tools.execute(
      bot.id,
      user.id,
      'CallUser',
      { reason: 'Urgent blocker' },
      { proactiveTurn: true },
    );
    expect(execProactiveOn.isError).toBeFalsy();
    const proHist = server.db.getJsonScope<Array<{ trigger?: string; preview?: string }>>(`proactive_history:${user.id}`, []);
    expect(proHist).toHaveLength(1);
    expect(proHist[0]?.trigger).toBe('call');
    expect(proHist[0]?.preview).toBe('Urgent blocker');
    await fetch(`${server.url}/local/voice/incoming/${String((execProactiveOn.output as { callId: string }).callId)}/respond`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'decline' }),
    });

    // 6. Per-bot override 'off' hides & blocks CallUser in BOTH interactive and proactive modes even when global is ON
    const botOff = await fetch(`${server.url}/local/agents/${bot.id}/proactive`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ proactiveCallMode: 'off' }),
    });
    expect(botOff.status).toBe(200);
    expect(server.kernel.tools.getToolsForAgent(bot.id, { userId: user.id }).some((t) => t.name === 'CallUser')).toBe(false);
    expect(server.kernel.tools.getToolsForAgent(bot.id, { userId: user.id, proactiveTurn: true }).some((t) => t.name === 'CallUser')).toBe(false);
    const execBotOff = await server.kernel.tools.execute(bot.id, user.id, 'CallUser', { reason: 'blocked' });
    expect(execBotOff.isError).toBe(true);
    expect(String((execBotOff.output as { error?: string }).error ?? '')).toContain('Voice calls are disabled');

    // 7. Turn global OFF and per-bot ON -> CallUser exposed for that bot in both modes
    await fetch(`${server.url}/local/proactive/settings`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaults: { proactiveCallEnabled: false } }),
    });
    await fetch(`${server.url}/local/agents/${bot.id}/proactive`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ proactiveCallMode: 'on' }),
    });
    expect(server.kernel.tools.getToolsForAgent(bot.id, { userId: user.id, proactiveTurn: true }).some((t) => t.name === 'CallUser')).toBe(true);

    // 8. Explicit botPerms deny still hides CallUser in interactive mode
    server.connectors.setBotToolPermissions(bot.id, { tools: { CallUser: 'deny' } });
    expect(server.kernel.tools.getToolsForAgent(bot.id, { userId: user.id }).some((t) => t.name === 'CallUser')).toBe(false);
  });

  it('lets a bot call the user during an interactive 1:1 chat turn while blocking shared-prefix automation calls', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-session-call-e2e-'));
    let mock!: Awaited<ReturnType<typeof startMockOpenAi>>;
    mock = await startMockOpenAi((_body, idx) => {
      if (idx === 0) {
        return {
          toolCalls: [
            {
              id: 'call_user_1',
              name: 'CallUser',
              arguments: { openingLine: '喂，我打过来了' },
            },
          ],
        };
      }
      if (idx === 1) {
        return { text: '已经给你拨过去了。' };
      }
      if (idx === 2) {
        return {
          toolCalls: [
            {
              id: 'call_user_auto',
              name: 'CallUser',
              arguments: { reason: 'Routine ping' },
            },
          ],
        };
      }
      return { text: 'Done.' };
    });
    const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: false });
    await server.start(false);
    cleanups.push({ server, dir });

    try {
      const setupRes = await fetch(`${server.url}/admin/api/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
        body: JSON.stringify({ username: 'admin', displayName: 'Admin', password: 'admin-password-1' }),
      });
      expect(setupRes.status).toBe(201);
      const login = server.auth.login(
        { deviceName: 'TestDev', platform: 'desktop', clientDeviceId: 'dev-pc-e2e', username: 'admin', password: 'admin-password-1' },
        server.url,
      );
      const user = server.db.getUserByUsername('admin')!;
      server.db.saveMemoryConfig({
        enabled: false,
        preCompactionFlush: false,
        autoDreamEnabled: false,
      });
      server.db.saveModelConfig({
        providers: [
          {
            id: 'mock-prov',
            name: 'Mock',
            apiFormat: 'openai',
            baseUrl: mock.url,
            apiKey: 'sk-mock',
          },
        ],
        profiles: [
          {
            id: 'mock-prof',
            name: 'Mock Profile',
            providerId: 'mock-prov',
            model: 'mock-model',
          },
        ],
        defaultRoute: { profileId: 'mock-prof' },
      });
      server.router.reloadFromDb();

      const sse = await openSseCapture(`${server.url}/events?channels=incoming-call`, login.token);
      try {
        // Global proactiveCallEnabled remains OFF (default)
        expect(resolveEffectiveProactiveCallEnabled(server.db, 'main', user.id)).toBe(false);

        server.kernel.sendPrompt({
          agentId: 'main',
          userId: user.id,
          clientNonce: 'call-me-1',
          prompt: '想我就给我打个电话呗',
        });
        await server.kernel.drainAgent('main');

        const firstToolNames = (mock.bodies[0]?.tools ?? []).map((t) => t.function?.name);
        expect(firstToolNames).toContain('CallUser');
        for (let i = 0; i < 20 && !sse.events.some((e) => e.payload.action === 'ringing'); i++) {
          await new Promise((r) => setTimeout(r, 50));
        }
        const ringing = sse.events.find((e) => e.channel === 'incoming-call' && e.payload.action === 'ringing');
        expect(ringing).toBeTruthy();
        expect(ringing?.payload.openingLine).toBe('喂，我打过来了');
        expect(server.db.getJsonScope<unknown[]>(`proactive_history:${user.id}`, [])).toHaveLength(0);

        // Decline active call so next turn starts clean
        await fetch(`${server.url}/local/voice/incoming/${String(ringing!.payload.callId)}/respond`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'decline' }),
        });

        // Shared-prefix automation turn keeps messages[0] and tools byte-identical to interactive turn,
        // adds the disable guard in the tail reminder, and blocks CallUser at execution time.
        server.kernel.sendPrompt({
          agentId: 'main',
          userId: user.id,
          clientNonce: 'auto-call-1',
          prompt: '[Inbound Webhook Payload]\n{"event":"ping"}',
          role: 'automation',
        });
        await server.kernel.drainAgent('main');

        expect(mock.bodies[2]?.messages[0]).toEqual(mock.bodies[0]?.messages[0]);
        expect(mock.bodies[2]?.tools).toEqual(mock.bodies[0]?.tools);
        const autoTail = String(mock.bodies[2]?.messages.at(-2)?.content ?? '');
        expect(autoTail).toContain('Proactive voice calls are disabled');
        const autoToolResults = (mock.bodies[3]?.messages ?? []).filter((m) => m.role === 'tool');
        expect(autoToolResults.length).toBeGreaterThanOrEqual(2);
        expect(String(autoToolResults[autoToolResults.length - 1]?.content ?? '')).toContain('Proactive Bot calls are disabled in settings');
      } finally {
        await sse.close();
      }
    } finally {
      await mock.close();
    }
  });

  it('broadcasts incoming-call SSE lifecycle, prevents concurrent rings (409), records declined receipt, and speaks openingLine', async () => {
    const { server, user, token, bot } = await setupHost();
    const sse = await openSseCapture(`${server.url}/events?channels=incoming-call`, token);

    try {
      // Test call allowed even when global toggle is OFF
      const ringRes = await fetch(`${server.url}/local/agents/${bot.id}/proactive-call`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          test: true,
          reason: 'Deployment ready',
          openingLine: 'Hey, deployment is done!',
          urgent: true,
        }),
      });
      expect(ringRes.status).toBe(200);
      const { call } = (await ringRes.json()) as { call: { callId: string; status: string } };
      expect(call.status).toBe('ringing');

      // Second concurrent call must return 409
      const conflictRes = await fetch(`${server.url}/local/agents/${bot.id}/proactive-call`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ test: true, reason: 'duplicate' }),
      });
      expect(conflictRes.status).toBe(409);

      // GET /local/voice/incoming returns active call
      const activeRes = await fetch(`${server.url}/local/voice/incoming`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const activeJson = (await activeRes.json()) as { call: { callId: string } | null };
      expect(activeJson.call?.callId).toBe(call.callId);

      // Decline records receipt and emits SSE 'declined'
      const declineRes = await fetch(`${server.url}/local/voice/incoming/${call.callId}/respond`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'decline' }),
      });
      expect(declineRes.status).toBe(200);
      const tailAfterDecline = server.db.getTranscriptTail(bot.id, undefined, 5).entries;
      expect(tailAfterDecline.some((e) => e.kind === 'voice-call' && (e as { ending?: string }).ending === 'declined')).toBe(true);

      // Start second call via CallUser tool (enabled for bot) and answer via /local/voice/session with incomingCallId
      await fetch(`${server.url}/local/agents/${bot.id}/proactive`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ proactiveCallMode: 'on' }),
      });
      const toolOut = await server.kernel.tools.execute(bot.id, user.id, 'CallUser', {
        reason: 'Confirm release',
        openingLine: 'Hi there, ready to review the release?',
      });
      expect(toolOut.isError).toBeFalsy();
      const callId2 = String((toolOut.output as { callId: string }).callId);

      const sessRes = await fetch(`${server.url}/local/voice/session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: bot.id, incomingCallId: callId2 }),
      });
      expect(sessRes.status).toBe(200);
      const sess = (await sessRes.json()) as { clientSecret: string; websocketUrl: string; callId: string };
      expect(sess.callId).toBe(callId2);

      // Connect WS and verify Bot automatically speaks openingLine
      const spokenText = await new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
        const timeout = setTimeout(() => {
          ws.close();
          reject(new Error('Timed out waiting for opening line transcript'));
        }, 5_000);
        ws.on('message', (data) => {
          const ev = JSON.parse(data.toString()) as { type?: string; transcript?: string };
          if (ev.type === 'response.audio_transcript.done' && ev.transcript) {
            clearTimeout(timeout);
            ws.close(1000, 'done');
            resolve(ev.transcript);
          }
        });
        ws.on('error', (err) => {
          clearTimeout(timeout);
          reject(err);
        });
      });
      expect(spokenText).toContain('ready to review the release');

      // Wait briefly for SSE events to flush
      for (let i = 0; i < 20 && sse.events.length < 4; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(sse.events.some((e) => e.channel === 'incoming-call' && e.payload.action === 'ringing')).toBe(true);
      expect(sse.events.some((e) => e.channel === 'incoming-call' && e.payload.action === 'declined')).toBe(true);
      expect(sse.events.some((e) => e.channel === 'incoming-call' && e.payload.action === 'accepted')).toBe(true);
    } finally {
      await sse.close();
    }
  });

  it('publishes ephemeral incoming-call events on /notifications/events without persisting DB notifications', async () => {
    const { server, user, token, bot } = await setupHost();
    const ac = new AbortController();
    const res = await fetch(`${server.url}/notifications/events`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: ac.signal,
    });
    expect(res.status).toBe(200);
    const notifEvents: Array<Record<string, unknown>> = [];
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
              notifEvents.push(JSON.parse(dataRaw) as Record<string, unknown>);
            }
          }
        }
      } catch {
        // aborted
      }
    })();

    try {
      const ringRes = await fetch(`${server.url}/local/agents/${bot.id}/proactive-call`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ test: true, reason: 'Urgent check-in', urgent: true }),
      });
      expect(ringRes.status).toBe(200);
      const { call } = (await ringRes.json()) as { call: { callId: string } };

      const respRes = await fetch(`${server.url}/local/voice/incoming/${call.callId}/respond`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'decline' }),
      });
      expect(respRes.status).toBe(200);

      for (let i = 0; i < 20 && notifEvents.length < 2; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const ringing = notifEvents.find((e) => e.type === 'incoming-call' && e.action === 'ringing');
      const declined = notifEvents.find((e) => e.type === 'incoming-call' && e.action === 'declined');
      expect(ringing).toBeTruthy();
      expect(ringing?.callId).toBe(call.callId);
      expect(String(ringing?.deepLink ?? '')).toContain(`?incomingCallId=${encodeURIComponent(call.callId)}`);
      expect(String(ringing?.deepLink ?? '')).not.toContain('voice=1');
      expect(declined).toBeTruthy();
      expect(declined?.callId).toBe(call.callId);

      // Must NOT insert any rows into SQLite notifications table
      const countRow = server.db.db
        .prepare('SELECT COUNT(*) as c FROM notifications WHERE user_id = ?')
        .get(user.id) as { c: number };
      expect(countRow.c).toBe(0);
    } finally {
      ac.abort();
      await pump;
    }
  });

  it('pre-generates opening audio asynchronously while ringing, reuses it on pickup, and aborts on decline/cancel/miss', async () => {
    const fakeMp3 = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x03]), Buffer.alloc(1024, 0x33)]);
    let ttsCalls = 0;
    let abortedSignals = 0;
    const mockFetch: FetchLike = async (_url, init) => {
      ttsCalls += 1;
      const sig = init?.signal as AbortSignal | undefined;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 260);
        if (sig) {
          sig.addEventListener(
            'abort',
            () => {
              abortedSignals += 1;
              clearTimeout(timer);
              reject(new DOMException('aborted', 'AbortError'));
            },
            { once: true },
          );
        }
      });
      return new Response(fakeMp3, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
    };

    const { server, user, token, bot } = await setupHost({ fetchImpl: mockFetch, forceDemoLlm: false });
    fs.writeFileSync(
      path.join(server.db.dataDir, 'voice.json'),
      JSON.stringify({
        enabled: true,
        tts: {
          enabled: true,
          provider: 'openai',
          endpoint: 'https://tts.example.test/v1/audio/speech',
          apiKey: 'sk-test',
        },
      }),
    );
    clearExternalServiceConfigCache();

    // 1. Default opening line builder
    expect(buildDefaultIncomingOpeningLine('小美', '服务器告警')).toBe('喂，我是小美，服务器告警');
    expect(buildDefaultIncomingOpeningLine('Nova', 'build failed')).toBe('Hi, this is Nova — build failed');
    expect(buildDefaultIncomingOpeningLine('小美')).toBe('喂，我是小美，找你聊一下。');
    expect(buildDefaultIncomingOpeningLine('Nova')).toBe('Hi, this is Nova calling — do you have a moment?');

    // 2. Non-blocking initiateIncomingCall returns well before 260ms TTS completes;
    //    accepting after TTS completes reuses cached audio (ttsCalls stays 1).
    const t0 = Date.now();
    const ring1 = server.voice.initiateIncomingCall({
      agentId: bot.id,
      userId: user.id,
      reason: '部署已完成',
    });
    const elapsed1 = Date.now() - t0;
    expect(ring1.ok).toBe(true);
    expect(elapsed1).toBeLessThan(150);
    if (!ring1.ok) return;
    expect(ring1.call.openingLine).toBe('喂，我是Nova，部署已完成');
    await new Promise((r) => setTimeout(r, 20));
    expect(ttsCalls).toBe(1);

    await new Promise((r) => setTimeout(r, 320));
    const sess1Res = await fetch(`${server.url}/local/voice/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: bot.id, incomingCallId: ring1.call.callId }),
    });
    expect(sess1Res.status).toBe(200);
    const sess1 = (await sess1Res.json()) as { clientSecret: string; websocketUrl: string };

    const mp3Events1 = await new Promise<number>((resolve, reject) => {
      let mp3Count = 0;
      const ws = new WebSocket(sess1.websocketUrl, [`xai-client-secret.${sess1.clientSecret}`]);
      const timeout = setTimeout(() => {
        ws.close();
        reject(new Error('Timed out waiting for pregen opening audio'));
      }, 4_000);
      ws.on('message', (data) => {
        const ev = JSON.parse(data.toString()) as { type?: string };
        if (ev.type === 'response.audio.mp3') mp3Count += 1;
        if (ev.type === 'response.done') {
          clearTimeout(timeout);
          ws.close(1000, 'done');
          resolve(mp3Count);
        }
      });
      ws.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });
    expect(mp3Events1).toBe(1);
    expect(ttsCalls).toBe(1);
    for (let i = 0; i < 40 && server.voice.hasActiveCallForUser(user.id); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }

    // 3. Slow TTS still in-flight on immediate pickup reuses the same promise (no double TTS call)
    const ring2 = server.voice.initiateIncomingCall({
      agentId: bot.id,
      userId: user.id,
      reason: 'Quick sync',
      openingLine: 'Hey, got a minute?',
    });
    expect(ring2.ok).toBe(true);
    if (!ring2.ok) return;
    await new Promise((r) => setTimeout(r, 20));
    expect(ttsCalls).toBe(2);

    const sess2Res = await fetch(`${server.url}/local/voice/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: bot.id, incomingCallId: ring2.call.callId }),
    });
    expect(sess2Res.status).toBe(200);
    const sess2 = (await sess2Res.json()) as { clientSecret: string; websocketUrl: string };
    const mp3Events2 = await new Promise<number>((resolve, reject) => {
      let mp3Count = 0;
      const ws = new WebSocket(sess2.websocketUrl, [`xai-client-secret.${sess2.clientSecret}`]);
      const timeout = setTimeout(() => {
        ws.close();
        reject(new Error('Timed out waiting for in-flight pregen opening audio'));
      }, 4_000);
      ws.on('message', (data) => {
        const ev = JSON.parse(data.toString()) as { type?: string };
        if (ev.type === 'response.audio.mp3') mp3Count += 1;
        if (ev.type === 'response.done') {
          clearTimeout(timeout);
          ws.close(1000, 'done');
          resolve(mp3Count);
        }
      });
      ws.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });
    expect(mp3Events2).toBe(1);
    expect(ttsCalls).toBe(2);
    for (let i = 0; i < 40 && server.voice.hasActiveCallForUser(user.id); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }

    // 4. Decline aborts in-flight pregen
    const beforeDeclineAborts = abortedSignals;
    const ring3 = server.voice.initiateIncomingCall({
      agentId: bot.id,
      userId: user.id,
      reason: 'Abort check decline',
    });
    expect(ring3.ok).toBe(true);
    if (!ring3.ok) return;
    await new Promise((r) => setTimeout(r, 20));
    server.voice.respondToIncomingCall({ callId: ring3.call.callId, userId: user.id, action: 'decline' });
    await new Promise((r) => setTimeout(r, 40));
    expect(abortedSignals).toBeGreaterThan(beforeDeclineAborts);

    // 5. Cancel aborts in-flight pregen
    const beforeCancelAborts = abortedSignals;
    const ring4 = server.voice.initiateIncomingCall({
      agentId: bot.id,
      userId: user.id,
      reason: 'Abort check cancel',
    });
    expect(ring4.ok).toBe(true);
    if (!ring4.ok) return;
    await new Promise((r) => setTimeout(r, 20));
    expect(server.voice.cancelIncomingCall(ring4.call.callId, user.id)).toBe(true);
    await new Promise((r) => setTimeout(r, 40));
    expect(abortedSignals).toBeGreaterThan(beforeCancelAborts);
  });

  it('still rings and delivers opening text transcript cleanly when TTS is unconfigured in non-demo mode', async () => {
    const { server, user, token, bot } = await setupHost({ forceDemoLlm: false });
    clearExternalServiceConfigCache();

    const ring = server.voice.initiateIncomingCall({
      agentId: bot.id,
      userId: user.id,
      reason: '请确认一下发布时间',
    });
    expect(ring.ok).toBe(true);
    if (!ring.ok) return;
    expect(ring.call.openingLine).toBe('喂，我是Nova，请确认一下发布时间');

    const sessRes = await fetch(`${server.url}/local/voice/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: bot.id, incomingCallId: ring.call.callId }),
    });
    expect(sessRes.status).toBe(200);
    const sess = (await sessRes.json()) as { clientSecret: string; websocketUrl: string };

    const transcript = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
      const timeout = setTimeout(() => {
        ws.close();
        reject(new Error('Timed out waiting for text-only opening transcript'));
      }, 4_000);
      ws.on('message', (data) => {
        const ev = JSON.parse(data.toString()) as { type?: string; transcript?: string };
        if (ev.type === 'response.audio_transcript.done' && ev.transcript) {
          clearTimeout(timeout);
          ws.close(1000, 'done');
          resolve(ev.transcript);
        }
      });
      ws.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });
    expect(transcript).toBe('喂，我是Nova，请确认一下发布时间');
  });
});
