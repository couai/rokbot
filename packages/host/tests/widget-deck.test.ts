import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WidgetDeckResponseSchema } from '@rokbot/protocol';
import { buildWidgetDeck } from '../src/kernel/widget-deck.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanupItems: Array<{ server?: HostServer; dir?: string }> = [];

afterEach(async () => {
  while (cleanupItems.length > 0) {
    const item = cleanupItems.pop()!;
    if (item.server) await item.server.stop();
    if (item.dir) fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

async function startTestHost() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-widget-deck-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: true,
    keepaliveMs: 1000,
  });
  const user = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Owner',
    password: 'admin-password-1',
  });
  await server.start(false);
  const login = server.auth.login(
    {
      deviceName: 'iPhone',
      platform: 'ios',
      clientDeviceId: 'ios-widget-test-1',
      username: 'admin',
      password: 'admin-password-1',
    },
    server.url,
  );
  cleanupItems.push({ server, dir });
  return { server, userId: user.id, token: login.token };
}

async function createBotViaRpc(
  server: HostServer,
  token: string,
  name: string,
  avatarColor = 'blue',
  avatarShape = 'cloud',
): Promise<string> {
  const res = await fetch(`${server.url}/api/createAgent`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ name, avatarColor, avatarShape }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { agent: { id: string } };
  return body.agent.id;
}

describe('GET /local/widget/deck & smart ranking engine', () => {
  it('requires authentication on /local/widget/deck', async () => {
    const { server } = await startTestHost();
    const res = await fetch(`${server.url}/local/widget/deck`);
    expect(res.status).toBe(401);
  });

  it('orders P0 attention > P1 running > P1 unread > frequent and builds hero + up to 3 quickJump', async () => {
    const { server, token } = await startTestHost();
    const now = Date.now();

    const pendingId = await createBotViaRpc(server, token, 'Atlas', 'blue');
    const runningId = await createBotViaRpc(server, token, 'Pixel', 'purple');
    const unreadId = await createBotViaRpc(server, token, 'Nova', 'green');
    await createBotViaRpc(server, token, 'Echo', 'pink');
    const hiddenId = await createBotViaRpc(server, token, 'SecretBot', 'gray');

    // Mark hidden bot hidden from sidebar
    server.db.db.prepare(`UPDATE agents SET is_hidden_from_sidebar = 1 WHERE id = ?`).run(hiddenId);

    // Make pendingId await approval (P0)
    server.db.appendTranscriptEntry(pendingId, {
      kind: 'send-message',
      id: 'entry-approval-1',
      timestampMs: now - 10_000,
      streaming: false,
      message: {
        type: 'auto-review-approval',
        title: 'Run git push',
        content: '需要确认 `git push origin main`',
        approval: { status: 'pending', expiresAtMs: now + 600_000 },
      },
    } as never);

    // Make runningId active with progress (P1 running)
    server.db.db.prepare(`UPDATE agents SET is_running = 1 WHERE id = ?`).run(runningId);
    server.db.db
      .prepare(
        `INSERT INTO agent_tasks (id, agent_id, title, status, done, created_at_ms, updated_at_ms)
         VALUES ('t1', ?, '编译核心包', 'done', 1, ?, ?),
                ('t2', ?, '运行单元测试', 'in_progress', 0, ?, ?)`,
      )
      .run(runningId, now - 5000, now - 4000, runningId, now - 3000, now - 1000);

    // Make unreadId have unread reply (P1 unread)
    server.db.db
      .prepare(`UPDATE agents SET has_unread = 1, unread_count = 2 WHERE id = ?`)
      .run(unreadId);
    server.db.appendTranscriptEntry(unreadId, {
      kind: 'send-message',
      id: 'entry-unread-1',
      timestampMs: now - 20_000,
      streaming: false,
      message: { type: 'text', content: '**杭州**午后转小雨，记得带伞。' },
    } as never);

    const res = await fetch(`${server.url}/local/widget/deck?tz=Asia/Shanghai&limit=6`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    const parsed = WidgetDeckResponseSchema.parse(json);

    expect(parsed.hero?.agentId).toBe(pendingId);
    expect(parsed.hero?.tier).toBe('attention');
    expect(parsed.hero?.statusKind).toBe('pending');
    expect(parsed.hero?.deepLink).toContain(`rokbot-local://agent/${encodeURIComponent(pendingId)}`);
    expect(parsed.hero?.voiceDeepLink).toContain('voice=1');

    expect(parsed.quickJump.length).toBeLessThanOrEqual(3);
    expect(parsed.quickJump.map((x) => x.agentId).slice(0, 2)).toEqual([runningId, unreadId]);
    expect(parsed.items.some((x) => x.agentId === hiddenId)).toBe(false);
    expect(parsed.counts.attention).toBe(1);
    expect(parsed.counts.running).toBe(1);
    expect(parsed.counts.unread).toBe(1);
    expect(parsed.suggestedRefreshSec).toBe(180);

    // Markdown should be stripped cleanly from preview
    const unreadItem = parsed.items.find((x) => x.agentId === unreadId);
    expect(unreadItem?.preview).toBe('杭州午后转小雨，记得带伞。');
  });

  it('recognizes time-of-day habits, audio voice context, and upcoming routines', async () => {
    const { server, userId, token } = await startTestHost();

    const morningId = await createBotViaRpc(server, token, 'MorningNews', 'blue');
    const voiceId = await createBotViaRpc(server, token, 'VoicePal', 'green');
    const routineId = await createBotViaRpc(server, token, 'Patrol', 'orange');

    // Fixed timestamp: 2026-12-26 08:30:00 Asia/Shanghai (UTC 00:30:00)
    const morningNowMs = Date.parse('2026-12-26T00:30:00.000Z');

    // Insert 4 historical user messages around 08:00-09:00 Asia/Shanghai for morningId
    for (let day = 1; day <= 4; day++) {
      const ts = morningNowMs - day * 24 * 60 * 60 * 1000;
      server.db.appendTranscriptEntry(morningId, {
        kind: 'message',
        id: `m-habit-${day}`,
        role: 'user',
        content: '今日早报',
        timestampMs: ts,
      } as never);
    }

    // Insert voice calls for voiceId
    for (let i = 1; i <= 3; i++) {
      const started = morningNowMs - i * 86_400_000;
      server.db.db
        .prepare(
          `INSERT INTO voice_calls (id, agent_id, user_id, started_at_ms, ended_at_ms, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(`vc-${i}`, voiceId, userId, started, started + 120_000, started);
    }

    // 1. Default morning context -> morningId wins by time_habit
    const morningDeck = buildWidgetDeck(server.db, {
      userId,
      role: 'admin',
      nowMs: morningNowMs,
      timeZone: 'Asia/Shanghai',
      context: 'default',
    });
    expect(morningDeck.timeBucket).toBe('morning');
    expect(morningDeck.hero?.agentId).toBe(morningId);
    expect(morningDeck.hero?.reasonCode).toBe('time_habit');
    expect(morningDeck.hero?.reasonLabelZh).toBe('早间常用');

    // 2. Audio context (Bluetooth/CarPlay) -> voiceId jumps to hero
    const audioDeck = buildWidgetDeck(server.db, {
      userId,
      role: 'admin',
      nowMs: morningNowMs,
      timeZone: 'Asia/Shanghai',
      context: 'audio',
    });
    expect(audioDeck.context).toBe('audio');
    expect(audioDeck.hero?.agentId).toBe(voiceId);
    expect(audioDeck.hero?.reasonCode).toBe('audio_voice');

    // 3. Routine starting in 15 min -> routineId surfaces with routine_soon
    server.db.db
      .prepare(
        `INSERT INTO automations (id, agent_id, name, trigger_type, cron, enabled, prompt, next_run_at_ms, created_at_ms, updated_at_ms)
         VALUES ('auto-1', ?, '晨间巡检', 'cron', '45 8 * * *', 1, '巡检服务', ?, ?, ?)`,
      )
      .run(routineId, morningNowMs + 15 * 60_000, morningNowMs - 1000, morningNowMs - 1000);

    const routineDeck = buildWidgetDeck(server.db, {
      userId,
      role: 'admin',
      nowMs: morningNowMs,
      timeZone: 'Asia/Shanghai',
      context: 'default',
    });
    const patrolItem = routineDeck.items.find((x) => x.agentId === routineId);
    expect(patrolItem?.reasonCode).toBe('routine_soon');
    expect(patrolItem?.reasonLabelZh).toBe('即将运行');
    expect(patrolItem?.preview).toContain('晨间巡检');
  });

  it('hides stale 42/42 task counts and goal round counters in /local/widget/deck', async () => {
    const { server, userId, token } = await startTestHost();
    const botId = await createBotViaRpc(server, token, 'FocusBot', 'blue');

    server.db.updateAgentFields(botId, {
      isRunning: true,
      activeProgress: {
        title: '整理多端发布说明',
        summary: '整理多端发布说明',
        currentStep: '运行脚本',
        phase: 'working',
        kind: 'goal',
        done: 42,
        total: 42,
        open: 0,
        blocked: 0,
        runningWorkers: 0,
        goalStatus: 'active',
        goalObjective: '整理多端发布说明并校验构建',
        goalRound: 4,
        goalMaxRounds: 10,
      },
    });

    const deck = buildWidgetDeck(server.db, { userId, role: 'admin', nowMs: Date.now() });
    const parsed = WidgetDeckResponseSchema.parse(deck);
    const item = parsed.items.find((x) => x.agentId === botId)!;
    expect(item.tier).toBe('running');
    expect(item.reasonLabelZh).toBe('推进目标');
    expect(item.reasonLabelZh).not.toContain('42/42');
    expect(item.reasonLabelZh).not.toContain('4/10');
    expect(item.progress?.done).toBe(0);
    expect(item.progress?.total).toBe(0);
    expect(item.preview).toContain('整理多端发布说明');
    expect(item.preview).not.toContain('运行脚本');
  });
});
