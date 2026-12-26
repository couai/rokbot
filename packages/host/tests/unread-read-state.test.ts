import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('Unread & Read State Accuracy', () => {
  let tmpDir: string;
  let server: HostServer;
  let token: string;
  let client: HostHttpClient;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-unread-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    token = server.auth.pair(
      { deviceName: 'Mobile', platform: 'android', clientDeviceId: 'unread-mobile', password: 'password123' },
      server.url,
    ).token;
    client = new HostHttpClient({ baseUrl: server.url, token });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('does not mark an agent unread when a turn completes without any visible bot message', async () => {
    const { agent } = (await client.request('POST', '/api/createAgent', {
      body: { name: 'SilentBot' },
    })) as { agent: { id: string } };

    vi.spyOn(server.kernel as any, 'runBotLoop').mockImplementation(async (rec: { id: string }) => {
      server.db.appendTranscriptEntry(rec.id, {
        kind: 'tool-call',
        id: 'tc-silent-1',
        name: 'noop',
        status: 'done',
        timestampMs: Date.now(),
      });
      return { input: 10, output: 5 };
    });

    server.db.updateAgentFields(agent.id, { hasUnread: false, unreadCount: 0, lastViewedAtMs: Date.now() - 10_000 });
    await server.kernel.runHiddenTurn(agent.id, server.db.listUsers()[0]!.id, 'background check');
    await server.kernel.drainAgent(agent.id);

    const rec = server.db.getAgentRecord(agent.id)!;
    expect(rec.hasUnread).toBe(false);
    expect(rec.unreadCount).toBe(0);
  });

  it('keeps an agent read if the user read its visible reply while the turn continued running', async () => {
    const { agent } = (await client.request('POST', '/api/createAgent', {
      body: { name: 'SlowFinishBot' },
    })) as { agent: { id: string } };

    vi.spyOn(server.kernel as any, 'runBotLoop').mockImplementation(async (rec: { id: string }) => {
      const replyTs = Date.now();
      server.db.appendTranscriptEntry(rec.id, {
        kind: 'send-message',
        id: 'sm-read-midturn',
        message: { type: 'text', content: 'Already seen!' },
        timestampMs: replyTs,
      });
      // User marks the chat read after the visible reply appeared, before turn-ended fires.
      server.db.updateAgentFields(rec.id, {
        hasUnread: false,
        unreadCount: 0,
        lastViewedAtMs: replyTs + 100,
      });
      await new Promise((r) => setTimeout(r, 20));
      server.db.appendTranscriptEntry(rec.id, {
        kind: 'tool-call',
        id: 'tc-cleanup-1',
        name: 'cleanup',
        status: 'done',
        timestampMs: replyTs + 200,
      });
      return { input: 10, output: 5 };
    });

    await server.kernel.runHiddenTurn(agent.id, server.db.listUsers()[0]!.id, 'run task');
    await server.kernel.drainAgent(agent.id);

    const rec = server.db.getAgentRecord(agent.id)!;
    expect(rec.hasUnread).toBe(false);
    expect(rec.unreadCount).toBe(0);
  });

  it('marks an agent unread when a visible bot reply is emitted without foreground view', async () => {
    const { agent } = (await client.request('POST', '/api/createAgent', {
      body: { name: 'ReplyBot' },
    })) as { agent: { id: string } };

    vi.spyOn(server.kernel as any, 'runBotLoop').mockImplementation(async (rec: { id: string }) => {
      server.db.appendTranscriptEntry(rec.id, {
        kind: 'send-message',
        id: 'sm-new-reply',
        message: { type: 'text', content: 'Here is your answer' },
        timestampMs: Date.now(),
      });
      return { input: 10, output: 5 };
    });

    server.db.updateAgentFields(agent.id, { hasUnread: false, unreadCount: 0, lastViewedAtMs: Date.now() - 10_000 });
    await server.kernel.runHiddenTurn(agent.id, server.db.listUsers()[0]!.id, 'notify user');
    await server.kernel.drainAgent(agent.id);

    const rec = server.db.getAgentRecord(agent.id)!;
    expect(rec.hasUnread).toBe(true);
    expect(rec.unreadCount).toBeGreaterThanOrEqual(1);
  });

  it('marks an agent unread when a non-onboarding turn fails with error without foreground view', async () => {
    const { agent } = (await client.request('POST', '/api/createAgent', {
      body: { name: 'ErrorBot' },
    })) as { agent: { id: string } };

    vi.spyOn(server.kernel as any, 'runBotLoop').mockRejectedValue(new Error('boom'));
    server.db.updateAgentFields(agent.id, { hasUnread: false, unreadCount: 0, lastViewedAtMs: Date.now() - 10_000 });
    await server.kernel.runHiddenTurn(agent.id, server.db.listUsers()[0]!.id, 'trigger error');
    await server.kernel.drainAgent(agent.id);

    const rec = server.db.getAgentRecord(agent.id)!;
    expect(rec.hasUnread).toBe(true);
    expect(rec.unreadCount).toBeGreaterThanOrEqual(1);
  });

  it('sets lastMessageAuthorId and lastMessagePreviewSource for user vs assistant entries', async () => {
    const { agent } = (await client.request('POST', '/api/createAgent', {
      body: { name: 'AuthorBot' },
    })) as { agent: { id: string } };

    server.db.appendTranscriptEntry(agent.id, {
      kind: 'message',
      id: 'u-msg-1',
      role: 'user',
      content: 'Hello bot',
      timestampMs: Date.now(),
    });
    const afterUserMsg = server.db.toAgentSummary(server.db.getAgentRecord(agent.id)!, true);
    expect(afterUserMsg.lastMessageAuthorId).toBe('user');
    expect(afterUserMsg.lastMessagePreviewSource).toBe('user');

    server.db.appendTranscriptEntry(agent.id, {
      kind: 'user-attachment',
      id: 'u-att-1',
      file_name: 'photo.png',
      file_path: '/tmp/photo.png',
      timestampMs: Date.now() + 10,
    });
    const afterUserAtt = server.db.toAgentSummary(server.db.getAgentRecord(agent.id)!, true);
    expect(afterUserAtt.lastMessageAuthorId).toBe('user');
    expect(afterUserAtt.lastMessagePreviewSource).toBe('user');

    server.db.appendTranscriptEntry(agent.id, {
      kind: 'send-message',
      id: 'a-msg-1',
      message: { type: 'text', content: 'Hi human' },
      timestampMs: Date.now() + 20,
    });
    const afterAssistant = server.db.toAgentSummary(server.db.getAgentRecord(agent.id)!, true);
    expect(afterAssistant.lastMessagePreviewSource).toBe('assistant');
  });

  it('sendAgentMessage with dispatchTurn=true defers unread until turn emits user-visible output (silent turn stays read)', async () => {
    const { agent: target } = (await client.request('POST', '/api/createAgent', {
      body: { name: 'TargetSilent' },
    })) as { agent: { id: string } };
    const ownerUserId = server.db.listUsers()[0]!.id;
    let sawUnreadWhileRunning: boolean | null = null;

    vi.spyOn(server.kernel as any, 'runBotLoop').mockImplementation(async (rec: { id: string }) => {
      const mid = server.db.getAgentRecord(rec.id)!;
      sawUnreadWhileRunning = mid.hasUnread;
      const baseTs = Date.now() - 10;
      // Silent turn: only emits a tool-call and an outbound inter-bot message (no user-visible reply)
      server.db.appendTranscriptEntry(rec.id, {
        kind: 'tool-call',
        id: 'tc-peer-1',
        name: 'noop',
        status: 'done',
        timestampMs: baseTs,
      });
      server.db.appendTranscriptEntry(rec.id, {
        kind: 'message',
        id: 'out-peer-1',
        role: 'assistant',
        content: 'ack back to sender',
        toAgent: { id: 'main', name: 'Main', kind: 'agent' },
        timestampMs: baseTs + 5,
      });
      return { input: 10, output: 5 };
    });

    server.db.updateAgentFields(target.id, { hasUnread: false, unreadCount: 0, lastViewedAtMs: Date.now() - 10_000 });
    const res = server.kernel.sendAgentMessage({
      fromAgentId: 'main',
      userId: ownerUserId,
      toAgentId: target.id,
      message: 'Please handle quietly',
      dispatchTurn: true,
    });
    expect(res.ok).toBe(true);
    await server.kernel.drainAgent(target.id);

    expect(sawUnreadWhileRunning).toBe(false);
    const rec = server.db.getAgentRecord(target.id)!;
    expect(rec.hasUnread).toBe(false);
    expect(rec.unreadCount).toBe(0);
    const summary = server.db.toAgentSummary(rec, true);
    expect(summary.lastViewedAt).toBeGreaterThanOrEqual(summary.lastMessageAt ?? 0);
  });

  it('sendAgentMessage with dispatchTurn=true marks target unread at turn end when visible reply is emitted', async () => {
    const { agent: target } = (await client.request('POST', '/api/createAgent', {
      body: { name: 'TargetVisible' },
    })) as { agent: { id: string } };
    const ownerUserId = server.db.listUsers()[0]!.id;
    let sawUnreadWhileRunning: boolean | null = null;

    vi.spyOn(server.kernel as any, 'runBotLoop').mockImplementation(async (rec: { id: string }) => {
      sawUnreadWhileRunning = server.db.getAgentRecord(rec.id)!.hasUnread;
      server.db.appendTranscriptEntry(rec.id, {
        kind: 'send-message',
        id: 'sm-target-reply',
        message: { type: 'text', content: 'Done and reporting to user!' },
        timestampMs: Date.now(),
      });
      return { input: 10, output: 5 };
    });

    server.db.updateAgentFields(target.id, { hasUnread: false, unreadCount: 0, lastViewedAtMs: Date.now() - 10_000 });
    const res = server.kernel.sendAgentMessage({
      fromAgentId: 'main',
      userId: ownerUserId,
      toAgentId: target.id,
      message: 'Report back to user',
      dispatchTurn: true,
    });
    expect(res.ok).toBe(true);
    await server.kernel.drainAgent(target.id);

    expect(sawUnreadWhileRunning).toBe(false);
    const rec = server.db.getAgentRecord(target.id)!;
    expect(rec.hasUnread).toBe(true);
    expect(rec.unreadCount).toBeGreaterThanOrEqual(1);
  });

  it('sendAgentMessage with dispatchTurn=false marks target unread when not actively viewed in foreground', async () => {
    const { agent: target } = (await client.request('POST', '/api/createAgent', {
      body: { name: 'TargetNoDispatch' },
    })) as { agent: { id: string } };
    const ownerUserId = server.db.listUsers()[0]!.id;

    server.db.updateAgentFields(target.id, { hasUnread: false, unreadCount: 0, lastViewedAtMs: Date.now() - 10_000 });
    const res = server.kernel.sendAgentMessage({
      fromAgentId: 'main',
      userId: ownerUserId,
      toAgentId: target.id,
      message: 'FYI note',
      dispatchTurn: false,
    });
    expect(res.ok).toBe(true);

    const rec = server.db.getAgentRecord(target.id)!;
    expect(rec.hasUnread).toBe(true);
    expect(rec.unreadCount).toBe(1);
  });

  it('does not mark an agent unread when only a fromAgent message is appended mid-turn', async () => {
    const { agent } = (await client.request('POST', '/api/createAgent', {
      body: { name: 'MidTurnPeerBot' },
    })) as { agent: { id: string } };

    vi.spyOn(server.kernel as any, 'runBotLoop').mockImplementation(async (rec: { id: string }) => {
      server.db.appendTranscriptEntry(rec.id, {
        kind: 'message',
        id: 'peer-mid-1',
        role: 'assistant',
        content: 'ping from another bot',
        fromAgent: { id: 'main', name: 'Main', kind: 'agent' },
        timestampMs: Date.now(),
      });
      return { input: 10, output: 5 };
    });

    server.db.updateAgentFields(agent.id, { hasUnread: false, unreadCount: 0, lastViewedAtMs: Date.now() - 10_000 });
    await server.kernel.runHiddenTurn(agent.id, server.db.listUsers()[0]!.id, 'check peer');
    await server.kernel.drainAgent(agent.id);

    const rec = server.db.getAgentRecord(agent.id)!;
    expect(rec.hasUnread).toBe(false);
    expect(rec.unreadCount).toBe(0);
  });

  it('does not send stale notifications/pushes or bump activity timestamps on silent automation turns', async () => {
    const { agent } = (await client.request('POST', '/api/createAgent', {
      body: { name: '小红书监控' },
    })) as { agent: { id: string } };
    const ownerUserId = server.db.listUsers()[0]!.id;
    const oldTs = Date.now() - 60_000;

    // Seed a historical assistant reply ("已记下，保持静默。")
    server.db.appendTranscriptEntry(agent.id, {
      kind: 'send-message',
      id: 'sm-old-silent-ack',
      streaming: false,
      message: { type: 'text', content: '已记下，保持静默。' },
      timestampMs: oldTs,
    });
    server.db.updateAgentFields(agent.id, {
      hasUnread: false,
      unreadCount: 0,
      notifyOnUpdatesEnabled: true,
      lastViewedAtMs: oldTs + 500,
      lastActivityAtMs: oldTs,
      updatedAtMs: oldTs,
    });

    const beforeRec = server.db.getAgentRecord(agent.id)!;
    const publishNotifSpy = vi.spyOn(server.bus, 'publishNotification');
    const pushSpy = vi.spyOn(server.push, 'dispatchToUserDevices').mockResolvedValue([]);

    // Silent automation turn: only tool call + thinking-only message (no visible bot reply)
    vi.spyOn(server.kernel as any, 'runBotLoop').mockImplementationOnce(async (rec: { id: string }) => {
      server.db.appendTranscriptEntry(rec.id, {
        kind: 'tool-call',
        id: 'tc-auto-silent-1',
        name: 'check_feed',
        status: 'done',
        timestampMs: Date.now(),
      });
      server.db.appendTranscriptEntry(rec.id, {
        kind: 'send-message',
        id: 'sm-auto-think-only',
        streaming: false,
        message: { type: 'text', content: '<think>No new posts found.</think>' },
        timestampMs: Date.now(),
      });
      return { input: 20, output: 10 };
    });

    await server.kernel.runHiddenTurn(agent.id, ownerUserId, '检查有没有新动态，没有就保持静默', {
      role: 'automation',
    });
    await server.kernel.drainAgent(agent.id);

    const notifCount = server.db.db
      .prepare('SELECT COUNT(*) AS c FROM notifications WHERE agent_id = ?')
      .get(agent.id) as { c: number };
    expect(notifCount.c).toBe(0);
    expect(publishNotifSpy).not.toHaveBeenCalled();
    expect(pushSpy).not.toHaveBeenCalled();

    const afterSilentRec = server.db.getAgentRecord(agent.id)!;
    expect(afterSilentRec.hasUnread).toBe(false);
    expect(afterSilentRec.unreadCount).toBe(0);
    expect(afterSilentRec.lastActivityAtMs).toBe(beforeRec.lastActivityAtMs);
    expect(afterSilentRec.updatedAtMs).toBe(beforeRec.updatedAtMs);

    // Subsequent automation turn DOES emit a real new reply -> sends fresh preview only
    vi.spyOn(server.kernel as any, 'runBotLoop').mockImplementationOnce(async (rec: { id: string }) => {
      server.db.appendTranscriptEntry(rec.id, {
        kind: 'send-message',
        id: 'sm-auto-real-reply',
        streaming: false,
        message: { type: 'text', content: '发现新动态：收到 2 条新评论' },
        timestampMs: Date.now(),
      });
      return { input: 25, output: 15 };
    });

    await server.kernel.runHiddenTurn(agent.id, ownerUserId, '检查有没有新动态', {
      role: 'automation',
    });
    await server.kernel.drainAgent(agent.id);

    const notifRows = server.db.db
      .prepare('SELECT body FROM notifications WHERE agent_id = ? ORDER BY created_at_ms ASC')
      .all(agent.id) as Array<{ body: string }>;
    expect(notifRows).toHaveLength(1);
    expect(notifRows[0]!.body).toBe('发现新动态：收到 2 条新评论');
    expect(publishNotifSpy).toHaveBeenCalledTimes(1);
    expect(publishNotifSpy).toHaveBeenCalledWith(
      ownerUserId,
      expect.objectContaining({ body: '发现新动态：收到 2 条新评论' }),
    );
    expect(pushSpy).toHaveBeenCalledTimes(1);
    expect(pushSpy).toHaveBeenCalledWith(
      ownerUserId,
      expect.objectContaining({ body: '发现新动态：收到 2 条新评论' }),
    );
  });

  it('keeps automation_runs.output_preview empty when a scheduled run emits no new reply', async () => {
    const { agent } = (await client.request('POST', '/api/createAgent', {
      body: { name: 'MonitorPreviewBot' },
    })) as { agent: { id: string } };
    const oldTs = Date.now() - 60_000;

    server.db.appendTranscriptEntry(agent.id, {
      kind: 'send-message',
      id: 'sm-prev-ack',
      streaming: false,
      message: { type: 'text', content: '已记下，保持静默。' },
      timestampMs: oldTs,
    });

    const auto = server.scheduler.createAutomation(agent.id, {
      name: 'PollXhs',
      cron: '* * * * *',
      prompt: '检查新动态',
      enabled: true,
    });
    server.db.db
      .prepare('UPDATE automations SET next_run_at_ms = ? WHERE id = ?')
      .run(Date.now() - 1_000, auto.id);

    vi.spyOn(server.kernel as any, 'runBotLoop').mockImplementationOnce(async (rec: { id: string }) => {
      server.db.appendTranscriptEntry(rec.id, {
        kind: 'tool-call',
        id: 'tc-poll-noop',
        name: 'check_updates',
        status: 'done',
        timestampMs: Date.now(),
      });
      return { input: 10, output: 5 };
    });

    const ran = await server.scheduler.tick(Date.now());
    expect(ran).toBe(1);

    let runRow: { status: string; output_preview: string } | undefined;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      runRow = server.db.db
        .prepare('SELECT status, output_preview FROM automation_runs WHERE automation_id = ? ORDER BY started_at_ms DESC LIMIT 1')
        .get(auto.id) as { status: string; output_preview: string } | undefined;
      if (runRow && runRow.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(runRow?.status).toBe('succeeded');
    expect(runRow?.output_preview).toBe('');
  });
});
