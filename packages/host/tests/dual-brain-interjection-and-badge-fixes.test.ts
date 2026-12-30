import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  classifyRunningTurnInterjection,
  formatPersonaStatusReply,
} from '../src/kernel/engine/frontdesk-triage.js';
import type { DecisionProvider } from '../src/kernel/providers/decision.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const mockServers: Array<{ close: () => Promise<void> }> = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(mockServers.splice(0).map((m) => m.close()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface RecordedChatBody {
  model: string;
  messages: Array<{ role: string; content: unknown; tool_calls?: unknown[] }>;
  tools?: Array<{ type: string; function?: { name: string } }>;
}

function startMockOpenAi(
  handler: (body: RecordedChatBody, callIndex: number, res: http.ServerResponse) => void,
) {
  return new Promise<{ url: string; calls: RecordedChatBody[]; close: () => Promise<void> }>((resolve) => {
    const calls: RecordedChatBody[] = [];
    const srv = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(ch as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RecordedChatBody;
        const idx = calls.length;
        calls.push(body);
        handler(body, idx, res);
        return;
      }
      res.writeHead(404).end();
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      const close = () => new Promise<void>((r) => srv.close(() => r()));
      mockServers.push({ close });
      resolve({ url: `http://127.0.0.1:${addr.port}/v1`, calls, close });
    });
  });
}

function writeSseText(res: http.ServerResponse, text: string) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 16, total_tokens: 116 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function writeSseTextAndToolCall(
  res: http.ServerResponse,
  text: string,
  toolCall: { id: string; name: string; arguments: Record<string, unknown> },
) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-test-tc',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-test-tc',
      object: 'chat.completion.chunk',
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: toolCall.id,
                type: 'function',
                function: { name: toolCall.name, arguments: JSON.stringify(toolCall.arguments) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-test-tc',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 100, completion_tokens: 24, total_tokens: 124 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function createServerAndAdmin() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-ux-badge-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
  servers.push(server);
  const admin = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'password123',
  });
  return { server, admin, dataDir };
}

describe('Interjection replies, awaitSubagent wakeup, and activity_inbox badges', () => {
  it('supports NEW_TASK label in classifyRunningTurnInterjection', async () => {
    let seenCandidates: readonly string[] | undefined;
    const mockProvider: DecisionProvider = {
      id: 'jev',
      kind: 'systemone-decision',
      model: 'jev-latest',
      async decide(req) {
        seenCandidates = req.candidates;
        return { label: 'NEW_TASK', providerKind: 'systemone-decision', model: 'jev-latest', latencyMs: 11 };
      },
    };
    const cls = await classifyRunningTurnInterjection({
      incomingText: '反重力现在在做什么任务',
      activeTaskSummary: '查看 linux.do 最新帖子',
      decisionProvider: mockProvider,
    });
    expect(cls.kind).toBe('NEW_TASK');
    expect(seenCandidates?.[0]).toBe('NEW_TASK');
  });

  it('removes robotic keyword command boilerplate from formatPersonaStatusReply and prioritizes non-STATUS_CHECK candidates', async () => {
    const snap = {
      stepIndex: 4,
      turnElapsedMs: 14_000,
    };
    for (const archetype of ['executive', 'companion', 'coach', 'researcher', 'concise'] as const) {
      const zh = formatPersonaStatusReply({ snapshot: snap, incomingText: '进展如何', archetype });
      expect(zh).not.toContain('换方式');
      expect(zh).not.toContain('说「停」');
      const en = formatPersonaStatusReply({ snapshot: snap, incomingText: 'status', archetype });
      expect(en).not.toContain('try another way');
    }

    let seenCandidates: readonly string[] | undefined;
    const mockProvider: DecisionProvider = {
      id: 'jev',
      kind: 'systemone-decision',
      model: 'jev-latest',
      async decide(req) {
        seenCandidates = req.candidates;
        return { label: 'UNRELATED_CHAT', providerKind: 'systemone-decision', model: 'jev-latest', latencyMs: 12 };
      },
    };
    const cls = await classifyRunningTurnInterjection({
      incomingText: 'tts已经好了',
      activeTaskSummary: '查一下上个版本以来rokbot的更新内容',
      decisionProvider: mockProvider,
    });
    expect(cls.kind).toBe('UNRELATED_CHAT');
    expect(seenCandidates?.[0]).not.toBe('STATUS_CHECK');
  });

  it('suppresses duplicate background wakeup and marks activity item read when awaitSubagent consumes a worker', async () => {
    const { server, admin } = createServerAndAdmin();
    const bot = server.db.listAllAgentRecords()[0]!;
    const hiddenTurnSpy = vi.spyOn(server.kernel, 'runHiddenTurn');

    const spawned = server.kernel.subagents.registerAndRun(
      {
        parentAgentId: bot.id,
        conversationAgentId: bot.id,
        subagentType: 'generalPurpose',
        prompt: 'Check git changelog',
        background: true,
      },
      async (ctx) => {
        await new Promise((r) => setTimeout(r, 30));
        ctx.recordStep();
        return { ok: true, result: 'All changes summarized.' };
      },
    );

    const outcome = await server.kernel.awaitSubagent(spawned.record.id, 5_000, bot.id, { suppressWakeup: true });
    expect(outcome?.status).toBe('done');
    await new Promise((r) => setTimeout(r, 60));

    // Must NOT trigger a duplicate hidden wakeup turn after awaitSubagent already received the result
    expect(hiddenTurnSpy).not.toHaveBeenCalled();

    // Activity item is recorded for history, but already marked read so taskbar badge stays clean
    const unread = server.db.listActivityInbox(admin.id, { status: 'unread', agentId: bot.id });
    expect(unread.filter((i) => i.kind === 'subagent-completed')).toHaveLength(0);
    const all = server.db.listActivityInbox(admin.id, { status: 'all', agentId: bot.id });
    expect(all.some((i) => i.kind === 'subagent-completed' && i.status === 'read')).toBe(true);
  });

  it('filters status-* entries out of runSidecarQuickReply history and injects liveStatusContext', async () => {
    const mock = await startMockOpenAi((_body, _idx, res) => {
      writeSseText(res, '目前是在主线直接查的，还没另开子任务。');
    });
    const { server, admin } = createServerAndAdmin();
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-test' }],
        profiles: [{ id: 'prof-1', name: 'Fast', providerId: 'p-mock', model: 'test-model' }],
        defaultRoute: { profileId: 'prof-1', effort: 'default', fallbacks: [] },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
    const bot = server.db.listAllAgentRecords()[0]!;
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'send-message',
      id: 'status-robotic-old',
      streaming: false,
      message: { type: 'text', content: '正在执行中：主线第 4 步。如需打断当前步骤可说「停」或「换方式」。' },
      timestampMs: Date.now() - 1000,
    });

    const ok = await server.kernel.runSidecarQuickReply(
      bot,
      admin.id,
      '现在是开子任务做的吗',
      undefined,
      'Main thread is actively running step 4. Active background worker sub-tasks: none.',
    );
    expect(ok).toBe(true);
    expect(mock.calls).toHaveLength(1);
    const serialized = JSON.stringify(mock.calls[0]!.messages);
    expect(serialized).not.toContain('主线第 4 步');
    expect(String(mock.calls[0]!.messages[0]!.content)).toContain('Active background worker sub-tasks: none.');
  });

  it('resolves approval-needed inbox items on approval expiry/resolution and clears agent inbox on markAgentViewed', async () => {
    const { server, admin } = createServerAndAdmin();
    await server.start(false);
    const bot = server.db.listAllAgentRecords()[0]!;

    // 1. Seed a stale approval-needed activity item whose approval row is already expired (or missing)
    server.db.createActivityItem({
      userId: admin.id,
      agentId: bot.id,
      kind: 'approval-needed',
      title: 'Approval needed: box_exec',
      body: 'stale approval',
      payload: { entryId: 'appr-stale-1' },
    });
    const reconciled = server.db.reconcileStaleApprovalActivities();
    expect(reconciled).toBe(1);
    expect(server.db.listActivityInbox(admin.id, { status: 'unread' })).toHaveLength(0);

    // 2. Seed a live pending approval + approval-needed activity item -> resolveApproval resolves the inbox item
    const cardId = 'appr-live-1';
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'send-message',
      id: cardId,
      streaming: false,
      message: {
        type: 'auto-review-approval',
        approval: {
          toolName: 'box_exec',
          status: 'pending',
          expiresAtMs: Date.now() + 60_000,
        },
      },
      timestampMs: Date.now(),
    });
    server.db.db
      .prepare(
        "INSERT INTO approvals (id, agent_id, entry_id, approval_type, tool_name, tool_args_json, action_signature, status, expires_at_ms, created_at_ms) VALUES (?, ?, ?, 'auto-review-approval', ?, ?, ?, 'pending', ?, ?)",
      )
      .run('appr-row-live-1', bot.id, cardId, 'box_exec', '{}', 'box_exec:ls', Date.now() + 60_000, Date.now());
    server.db.createActivityItem({
      userId: admin.id,
      agentId: bot.id,
      kind: 'approval-needed',
      title: 'Approval needed: box_exec',
      payload: { entryId: cardId },
    });
    expect(server.db.listActivityInbox(admin.id, { status: 'unread' })).toHaveLength(1);

    await server.kernel.resolveApproval({ agentId: bot.id, entryId: cardId, decision: 'deny' });
    expect(server.db.listActivityInbox(admin.id, { status: 'unread' })).toHaveLength(0);

    // 3. Seed subagent-completed + pending approval-needed -> markAgentViewed clears non-approval item while keeping live approval
    server.db.createActivityItem({
      userId: admin.id,
      agentId: bot.id,
      kind: 'subagent-completed',
      title: 'Subagent completed',
    });
    server.db.createActivityItem({
      userId: admin.id,
      agentId: bot.id,
      kind: 'approval-needed',
      title: 'Live approval',
      payload: { entryId: 'appr-still-open' },
    });

    const clearedByView = server.db.markAgentActivityRead(admin.id, bot.id);
    expect(clearedByView).toBe(1);
    const remainingUnread = server.db.listActivityInbox(admin.id, { status: 'unread', agentId: bot.id });
    expect(remainingUnread).toHaveLength(1);
    expect(remainingUnread[0]!.kind).toBe('approval-needed');
  });

  it('allows concurrent non-computerUse workers without workspace lock contention while keeping desktop-gui lock exclusive', async () => {
    const { server, admin } = createServerAndAdmin();
    const bot = server.db.listAllAgentRecords()[0]!;

    vi.spyOn(server.kernel, 'resolvePromptBoxEnv').mockReturnValue({
      boxMode: 'host',
      boxAvailable: true,
      boxWorkspaceRoot: '/Volumes/ORICO/rokbot-host/workspace',
      boxGuiAvailable: true,
      boxVncAvailable: false,
    });

    const w1 = await server.kernel.dispatchWorkerTask({
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      userId: admin.id,
      prompt: 'Check linux.do latest post',
      subagentType: 'browserUse',
      background: true,
    });
    const w2 = await server.kernel.dispatchWorkerTask({
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      userId: admin.id,
      prompt: 'Check agy recent tasks',
      subagentType: 'generalPurpose',
      background: true,
    });
    expect(w1.ok).toBe(true);
    expect(w1.status).toBe('running');
    expect(w2.ok).toBe(true);
    expect(w2.status).toBe('running');

    // Non-blocking steer returns ok and mode=steered
    const steered = await server.kernel.messageWorker({
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      userId: admin.id,
      subagentId: String(w1.subagentId),
      message: 'Focus on pinned threads',
      awaitResult: false,
    });
    expect(steered.ok).toBe(true);
    expect(steered.mode).toBe('steered');

    // Two computerUse workers still enforce exclusive desktop-gui lock
    const c1 = await server.kernel.dispatchWorkerTask({
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      userId: admin.id,
      prompt: 'Click button A',
      subagentType: 'computerUse',
      background: true,
    });
    const c2 = await server.kernel.dispatchWorkerTask({
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      userId: admin.id,
      prompt: 'Click button B',
      subagentType: 'computerUse',
      background: true,
    });
    expect(c1.ok).toBe(true);
    expect(c2.ok).toBe(false);
    expect(c2.status).toBe('locked');
    expect(c2.resource).toBe('desktop-gui');

    server.kernel.cancelWorker({ parentAgentId: bot.id, conversationAgentId: bot.id, subagentId: String(w1.subagentId) });
    server.kernel.cancelWorker({ parentAgentId: bot.id, conversationAgentId: bot.id, subagentId: String(w2.subagentId) });
    server.kernel.cancelWorker({ parentAgentId: bot.id, conversationAgentId: bot.id, subagentId: String(c1.subagentId) });
    await server.kernel.drainAgent(bot.id);
  });

  it('deduplicates open agent_tasks on create by key and closes all open duplicates on update by key', () => {
    const { server } = createServerAndAdmin();
    const bot = server.db.listAllAgentRecords()[0]!;

    // Creating twice with the same open key updates in place instead of inserting duplicates
    server.db.mutateAgentTask(bot.id, { op: 'create', key: 'rokbot-update', title: '查更新 v1', status: 'queued' });
    server.db.mutateAgentTask(bot.id, { op: 'create', key: 'rokbot-update', title: '查更新 v2', status: 'in_progress' });
    let openRows = server.db.db
      .prepare("SELECT * FROM agent_tasks WHERE agent_id = ? AND task_key = 'rokbot-update' AND done = 0")
      .all(bot.id) as Array<{ title: string; status: string }>;
    expect(openRows).toHaveLength(1);
    expect(openRows[0]!.title).toBe('查更新 v2');
    expect(openRows[0]!.status).toBe('in_progress');

    // Simulate legacy duplicate rows already in DB -> updating by key to done closes all of them
    server.db.db
      .prepare(
        "INSERT INTO agent_tasks (id, agent_id, task_key, title, status, notes, done, read, pinned, kind, created_at_ms, updated_at_ms) VALUES (?, ?, 'rokbot-update', 'dup1', 'queued', '', 0, 0, 0, 'task', ?, ?)",
      )
      .run('legacy-dup-1', bot.id, Date.now(), Date.now());
    server.db.db
      .prepare(
        "INSERT INTO agent_tasks (id, agent_id, task_key, title, status, notes, done, read, pinned, kind, created_at_ms, updated_at_ms) VALUES (?, ?, 'rokbot-update', 'dup2', 'in_progress', '', 0, 0, 0, 'task', ?, ?)",
      )
      .run('legacy-dup-2', bot.id, Date.now(), Date.now());

    server.db.mutateAgentTask(bot.id, { op: 'update', key: 'rokbot-update', status: 'done' });
    openRows = server.db.db
      .prepare("SELECT * FROM agent_tasks WHERE agent_id = ? AND task_key = 'rokbot-update' AND done = 0")
      .all(bot.id) as Array<{ title: string; status: string }>;
    expect(openRows).toHaveLength(0);
  });

  it('publishes video send_file artifacts from non-voice workers as video entries and suppresses voice worker chat leakage', async () => {
    const mock = await startMockOpenAi((body, idx, res) => {
      const hasToolRes = body.messages.some((m) => m.role === 'tool');
      if (!hasToolRes) {
        const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
        const txt = String(lastUser?.content ?? '');
        const filePath = txt.match(/PATH:(\S+)/)?.[1] ?? '';
        writeSseTextAndToolCall(res, '', {
          id: `tc-vid-${idx}`,
          name: 'send_file',
          arguments: { path: filePath, caption: 'Promo Video' },
        });
        return;
      }
      writeSseText(res, '已发给你。');
    });

    const { server, admin } = createServerAndAdmin();
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-test' }],
        profiles: [{ id: 'prof-1', name: 'Fast', providerId: 'p-mock', model: 'test-model' }],
        defaultRoute: { profileId: 'prof-1', effort: 'default', fallbacks: [] },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
    const bot = server.db.listAllAgentRecords()[0]!;
    const attDir = path.join(server.db.agentsDir, bot.id, 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    const mp4Path = path.join(attDir, 'demo-promo.mp4');
    fs.writeFileSync(mp4Path, Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]));

    // 1. Direct send_file returns videoAttachment (not fileAttachment) for video/* MIME
    const directRes = await server.kernel.tools.execute(bot.id, admin.id, 'send_file', {
      path: mp4Path,
      caption: 'Direct Video',
    });
    expect(directRes.isError).not.toBe(true);
    expect(directRes.videoAttachment?.mimeType).toBe('video/mp4');
    expect(directRes.fileAttachment).toBeUndefined();

    // 2. Non-voice worker executing send_file publishes a transcript video entry and syncs activeProgress immediately
    const upsertedEvents: Array<{ agent?: { activeProgress?: { runningWorkers?: number } | null } }> = [];
    const origPublish = server.bus.publish.bind(server.bus);
    vi.spyOn(server.bus, 'publish').mockImplementation((channel, payload, opts) => {
      if (channel === 'agent-upserted') {
        upsertedEvents.push(payload as { agent?: { activeProgress?: { runningWorkers?: number } | null } });
      }
      return origPublish(channel, payload, opts);
    });

    const dispatched = await server.kernel.dispatchWorkerTask({
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      userId: admin.id,
      prompt: `Send PATH:${mp4Path}`,
      subagentType: 'generalPurpose',
      background: true,
    });
    expect(dispatched.ok).toBe(true);
    expect(upsertedEvents.some((e) => (e.agent?.activeProgress?.runningWorkers ?? 0) >= 1)).toBe(true);
    await server.kernel.awaitSubagent(String(dispatched.subagentId), 5_000, bot.id, { suppressWakeup: true });
    await server.kernel.drainAgent(bot.id);

    const afterChatWorker = server.db.getTranscriptTail(bot.id, undefined, 20).entries;
    const videoEntries = afterChatWorker.filter(
      (e) =>
        e.kind === 'send-message' &&
        (e as { message?: { type?: string } }).message?.type === 'video',
    );
    expect(videoEntries).toHaveLength(1);

    // 3. Voice-origin worker must NOT leak send_file entries into main chat transcript
    const voiceWorker = server.kernel.executeSubagentLoop({
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      userId: admin.id,
      prompt: `Send PATH:${mp4Path}`,
      subagentType: 'generalPurpose',
      background: true,
      origin: 'voice',
    });
    await voiceWorker.promise;
    const afterVoiceWorker = server.db.getTranscriptTail(bot.id, undefined, 20).entries;
    const videoEntriesAfterVoice = afterVoiceWorker.filter(
      (e) =>
        e.kind === 'send-message' &&
        (e as { message?: { type?: string } }).message?.type === 'video',
    );
    expect(videoEntriesAfterVoice).toHaveLength(1);
  });
});
