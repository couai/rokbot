import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HostSseEnvelopeSchema } from '@rokbot/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { resolveEffectiveProactiveCallEnabled } from '../src/kernel/proactive.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<{ server?: HostServer; dir?: string }> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const item = cleanups.pop()!;
    if (item.server) await item.server.stop();
    if (item.dir) fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

async function setupHost() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-proactive-call-'));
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

describe('Proactive Bot Calls (default OFF)', () => {
  it('defaults to OFF globally and hides CallUser tool until enabled or overridden per-bot', async () => {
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

    // 2. CallUser hidden from tool specs when OFF
    const toolsOff = server.kernel.tools.getToolsForAgent(bot.id, { userId: user.id });
    expect(toolsOff.some((t) => t.name === 'CallUser')).toBe(false);

    // 3. Direct tool execution blocked when OFF
    const execOff = await server.kernel.tools.execute(bot.id, user.id, 'CallUser', { reason: 'check in' });
    expect(execOff.isError).toBe(true);

    // 4. Non-test API endpoint returns 403 when OFF
    const apiOff = await fetch(`${server.url}/local/agents/${bot.id}/proactive-call`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'urgent check' }),
    });
    expect(apiOff.status).toBe(403);

    // 5. Enable globally -> CallUser exposed for bot, still NEVER for group
    const putRes = await fetch(`${server.url}/local/proactive/settings`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaults: { proactiveCallEnabled: true } }),
    });
    expect(putRes.status).toBe(200);
    expect(server.kernel.tools.getToolsForAgent(bot.id, { userId: user.id }).some((t) => t.name === 'CallUser')).toBe(true);
    expect(server.kernel.tools.getToolsForAgent(group.id, { userId: user.id }).some((t) => t.name === 'CallUser')).toBe(false);

    // 6. Per-bot override 'off' hides CallUser even when global is ON
    const botOff = await fetch(`${server.url}/local/agents/${bot.id}/proactive`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ proactiveCallMode: 'off' }),
    });
    expect(botOff.status).toBe(200);
    expect(server.kernel.tools.getToolsForAgent(bot.id, { userId: user.id }).some((t) => t.name === 'CallUser')).toBe(false);

    // 7. Turn global OFF and per-bot ON -> CallUser exposed for that bot only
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
    expect(server.kernel.tools.getToolsForAgent(bot.id, { userId: user.id }).some((t) => t.name === 'CallUser')).toBe(true);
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
});
