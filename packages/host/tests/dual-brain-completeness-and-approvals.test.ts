import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_ALWAYS_ON_TOOLS,
  FRONTDESK_ON_DEMAND_TOOLS,
  FRONTDESK_SLIM_TOOLS,
  classifyWorkerToolDomain,
  filterToolsForWorkerDomain,
  isPureStopOnlyMessage,
  partitionDeferredTools,
} from '../src/kernel/engine/index.js';
import { sortToolsDeterministically } from '../src/kernel/providers/canonical-json.js';
import type { ToolSpec } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const mockServers: Array<{ close: () => Promise<void> }> = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.ROKBOT_DUAL_BRAIN_FRONTDESK;
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(mockServers.splice(0).map((m) => m.close()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface RecordedChatBody {
  model: string;
  messages: Array<{ role: string; content: unknown; tool_calls?: unknown[] }>;
  tools?: Array<{ type: string; function?: { name: string; parameters?: Record<string, unknown> } }>;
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

function writeSseToolCall(
  res: http.ServerResponse,
  call: { id: string; name: string; arguments: Record<string, unknown> },
  text = '',
) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  if (text) {
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
      })}\n\n`,
    );
  }
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion.chunk',
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: call.id,
                type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.arguments) },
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
      id: 'chatcmpl-test',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 100, completion_tokens: 24, total_tokens: 124 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function createServerWithMockModel(mockUrl: string) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-db-complete-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  server.db.saveModelConfig(
    {
      version: 1,
      providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mockUrl, apiKey: 'sk-test' }],
      profiles: [{ id: 'prof-1', name: 'Fast', providerId: 'p-mock', model: 'gpt-4o-mini', supportsVision: true }],
      defaultRoute: { profileId: 'prof-1', effort: 'default', fallbacks: [] },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    },
    'ok',
    null,
  );
  return { server, admin };
}

function createTestAgent(server: HostServer, ownerUserId: string, name: string) {
  const base = server.db.listAllAgentRecords()[0]!;
  const id = `bot-${name.toLowerCase()}-${Math.random().toString(36).slice(2, 8)}`;
  const rec = {
    ...base,
    id,
    ownerUserId,
    name,
    title: name,
    isGroup: false,
    isRunning: false,
    hasUnread: false,
    unreadCount: 0,
    awaitingUserResponse: null,
  };
  server.db.insertAgent(rec);
  return server.db.getAgentRecord(id)!;
}

async function waitFor<T>(fn: () => T | undefined | null | false, timeoutMs = 6000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

describe('Dual-brain frontdesk completeness, defaults, domain filtering, approvals, and KV parity', () => {
  it('defaults dualBrainFrontdesk to false across fresh DB, kernel, and tool serialization strips internal source', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-db-default-'));
    tmpDirs.push(dataDir);
    const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
    servers.push(server);
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });

    expect(server.db.getHostSettings(admin.id).dualBrainFrontdesk).toBe(false);
    expect(server.kernel.isDualBrainFrontdeskEnabled(admin.id)).toBe(false);

    // sortToolsDeterministically must strip internal `source` metadata before wire serialization
    const wire = sortToolsDeterministically([
      { name: 'feishu_send_message', description: 'Send Feishu msg', parameters: { b: 1, a: 2 }, source: 'connector' },
      { name: 'box_exec', description: 'Exec', parameters: {}, source: 'builtin' },
    ]);
    expect(wire.map((t) => t.name)).toEqual(['box_exec', 'feishu_send_message']);
    expect('source' in wire[0]!).toBe(false);
    expect('source' in wire[1]!).toBe(false);
    expect(Object.keys(wire[1]!.parameters)).toEqual(['a', 'b']);
  });

  it('keeps message_agent and coordination/lightweight tools on Frontdesk and CORE_ALWAYS_ON_TOOLS', () => {
    for (const name of [
      'message_agent',
      'ListAgents',
      'CreateGroupChat',
      'ListGroupBots',
      'ReadGroupChat',
      'PostToGroupChat',
      'CallUser',
      'TransferVoiceCall',
      'TranscribeAudio',
      'doc_extract_text',
      'search_transcripts',
      'load_skill',
      'ListRoutines',
      'CreateRoutine',
      'UpdateRoutine',
      'SetRoutineEnabled',
      'proactive_schedule_hint',
      'UpdateProfile',
      'UpdateAvatar',
      'DeleteNote',
      'canvas_create',
      'canvas_update',
      'canvas_read',
      'ReadSpilledOutput',
      'ToolSearch',
    ]) {
      expect(FRONTDESK_SLIM_TOOLS.has(name), `${name} missing from FRONTDESK_SLIM_TOOLS`).toBe(true);
    }
    for (const heavy of ['box_exec', 'box_write_file', 'computer_act', 'oasis_act', 'Task', 'spawn_subagent']) {
      expect(FRONTDESK_SLIM_TOOLS.has(heavy), `${heavy} should NOT be on frontdesk`).toBe(false);
    }
    for (const onDemand of [
      'ManagePlan',
      'ManageGoal',
      'RunRalphLoop',
      'TeamTasks',
      'RunWorkflow',
      'CreateAgent',
      'UpdateAgent',
      'DeleteAgent',
      'ManageGroupMembers',
      'UpdateSkill',
      'DeleteSkill',
      'ProposeSkillUpdate',
      'DeleteRoutine',
      'InspectRoutineSchedule',
      'canvas_list',
      'canvas_delete',
      'ListPlugins',
      'ManagePlugin',
      'HostSystemInfo',
      'request_connector_auth',
    ]) {
      expect(FRONTDESK_ON_DEMAND_TOOLS.has(onDemand), `${onDemand} missing from FRONTDESK_ON_DEMAND_TOOLS`).toBe(true);
      expect(FRONTDESK_SLIM_TOOLS.has(onDemand), `${onDemand} should be on-demand, not always-on`).toBe(false);
    }
    for (const alwaysOn of ['message_agent', 'ListAgents', 'CreateGroupChat', 'ListGroupBots', 'ReadGroupChat', 'PostToGroupChat', 'ManageGroupMembers', 'doc_extract_text', 'DeleteNote']) {
      expect(CORE_ALWAYS_ON_TOOLS.has(alwaysOn), `${alwaysOn} missing from CORE_ALWAYS_ON_TOOLS`).toBe(true);
    }

    // Even with >45 tools in single-brain mode, message_agent stays active (never deferred)
    const manyTools: ToolSpec[] = Array.from({ length: 50 }, (_, i) => ({
      name: `custom_tool_${i}`,
      description: `desc ${i}`,
      parameters: {},
    }));
    manyTools.push({ name: 'message_agent', description: 'Message bot', parameters: {} });
    const part = partitionDeferredTools(manyTools, new Set(), { enabled: true, threshold: 45 });
    expect(part.activeTools.some((t) => t.name === 'message_agent')).toBe(true);
  });

  it('preserves connector/plugin tools and core coordination tools across worker domain filters', async () => {
    expect(await classifyWorkerToolDomain({ promptText: '去飞书给团队发一条消息' })).toBe('ADMIN_MCP');
    expect(await classifyWorkerToolDomain({ promptText: '查看反重力 AGY 最近会话' })).toBe('ADMIN_MCP');

    const sample: ToolSpec[] = [
      { name: 'SendToUser', description: '', parameters: {} },
      { name: 'box_exec', description: '', parameters: {} },
      { name: 'computer_act', description: '', parameters: {} },
      { name: 'message_agent', description: '', parameters: {} },
      { name: 'CopyToBox', description: '', parameters: {} },
      { name: 'CopyFromBox', description: '', parameters: {} },
      { name: 'load_skill', description: '', parameters: {} },
      { name: 'ManagePlan', description: '', parameters: {} },
      { name: 'ManageGoal', description: '', parameters: {} },
      { name: 'ListPlugins', description: '', parameters: {} },
      { name: 'feishu_send_message', description: '', parameters: {}, source: 'connector' },
      { name: 'gcal_list_events', description: '', parameters: {}, source: 'connector' },
      { name: 'github_list_issues', description: '', parameters: {}, source: 'connector' },
      { name: 'my_custom_mcp_xyz', description: '', parameters: {}, source: 'connector' },
      { name: 'plugin_agy_remote_status', description: '', parameters: {}, source: 'plugin' },
    ];

    const adminFiltered = filterToolsForWorkerDomain(sample, 'ADMIN_MCP').map((t) => t.name);
    for (const expected of [
      'feishu_send_message',
      'gcal_list_events',
      'github_list_issues',
      'my_custom_mcp_xyz',
      'plugin_agy_remote_status',
      'message_agent',
      'CopyToBox',
      'CopyFromBox',
      'load_skill',
      'ManagePlan',
      'ManageGoal',
    ]) {
      expect(adminFiltered, `${expected} missing in ADMIN_MCP`).toContain(expected);
    }

    const codeFiltered = filterToolsForWorkerDomain(sample, 'CODE_WORKSPACE').map((t) => t.name);
    expect(codeFiltered).toContain('box_exec');
    expect(codeFiltered).toContain('CopyToBox');
    expect(codeFiltered).toContain('message_agent');
    expect(codeFiltered).toContain('my_custom_mcp_xyz');
    expect(codeFiltered).not.toContain('computer_act');
  });

  it.skip('allows bot-to-bot message_agent directly in Dual-Brain mode and skips CONTINUE_WORKER lane hint on wakeups', async () => {
    const seenPrompts: string[] = [];
    const seenToolNames: string[][] = [];
    const mock = await startMockOpenAi((body, idx, res) => {
      seenToolNames.push((body.tools ?? []).map((t) => t.function?.name ?? ''));
      const userJoined = body.messages
        .filter((m) => m.role === 'user')
        .map((m) => String(m.content ?? ''))
        .join('\n');
      seenPrompts.push(userJoined);
      const hasToolRes = body.messages.some((m) => m.role === 'tool');
      if (idx === 0 && !hasToolRes) {
        writeSseToolCall(
          res,
          { id: 'tc-msg-1', name: 'message_agent', arguments: { toAgentName: 'Beta', message: 'Ping from Alpha' } },
          '我这就给 Beta 发消息。',
        );
        return;
      }
      writeSseText(res, '已收到。');
    });

    const { server, admin } = createServerWithMockModel(mock.url);
    server.db.setHostSettings(admin.id, 'admin', { dualBrainFrontdesk: true });
    const alpha = createTestAgent(server, admin.id, 'Alpha');
    const beta = createTestAgent(server, admin.id, 'Beta');

    server.kernel.sendPrompt({
      agentId: alpha.id,
      userId: admin.id,
      clientNonce: 'db-msg-agent-1',
      prompt: '给 Beta 发消息说 Ping from Alpha',
    });
    await server.kernel.drainAgent(alpha.id);
    await server.kernel.drainAgent(beta.id);

    expect(seenToolNames[0]).toContain('message_agent');
    expect(seenToolNames[0]).not.toContain('box_exec');
    const betaEntries = server.db.getTranscriptTail(beta.id, undefined, 20).entries;
    expect(
      betaEntries.some((e) => e.kind === 'message' && String((e as { content?: string }).content ?? '').includes('Ping from Alpha')),
    ).toBe(true);

    // Trigger a hidden wakeup turn containing the English word "continue" while a sticky worker exists
    (server.kernel as unknown as { lastStickyWorkerByConv: Map<string, unknown> }).lastStickyWorkerByConv.set(alpha.id, {
      subagentId: 'sub-sticky-1',
      summary: 'Old task',
      settledAtMs: Date.now(),
    });
    const beforeWakeIdx = seenPrompts.length;
    await server.kernel.runHiddenTurn(
      alpha.id,
      admin.id,
      '[A background task just completed] review the result and either continue working or report the outcome.',
      { role: 'parent' },
    );
    await server.kernel.drainAgent(alpha.id);
    const wakePromptSeen = seenPrompts.slice(beforeWakeIdx).join('\n');
    expect(wakePromptSeen).not.toContain('Suggested lane: CONTINUE_WORKER');
  });

  it('bubbles interactive approval cards from workers (allow executes once, deny returns error) and enforces high-risk auto-review', async () => {
    let phase: 'allow' | 'deny' | 'highrisk' = 'allow';
    const mock = await startMockOpenAi((body, idx, res) => {
      const sysPrompt = String(body.messages[0]?.content ?? '');
      if (sysPrompt.includes('## Dual-Brain Frontdesk Mode')) {
        writeSseText(res, '已处理完毕。');
        return;
      }
      const hasToolRes = body.messages.some((m) => m.role === 'tool');
      if (!hasToolRes) {
        const cmd = phase === 'highrisk' ? 'rm -rf /important-data' : 'echo worker-approved';
        writeSseToolCall(res, { id: `tc-apr-${phase}-${idx}`, name: 'box_exec', arguments: { command: cmd } });
        return;
      }
      const lastTool = [...body.messages].reverse().find((m) => m.role === 'tool');
      writeSseText(res, `RESULT:${String(lastTool?.content ?? '')}`);
    });

    const { server, admin } = createServerWithMockModel(mock.url);
    const bot = createTestAgent(server, admin.id, 'WorkerBot');
    const execSpy = vi.spyOn(server.kernel.tools, 'execute').mockResolvedValue({
      output: { ok: true, stdout: 'ran-once' },
      isError: false,
    });

    // 1. Default localToolPermission: 'ask' -> worker emits apr-... card and waits for allow
    server.db.setHostSettings(admin.id, 'admin', { dualBrainFrontdesk: true, localToolPermission: 'ask' });
    const wAllow = await server.kernel.dispatchWorkerTask({
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      userId: admin.id,
      prompt: 'Run echo worker-approved',
      subagentType: 'generalPurpose',
      background: true,
    });
    const allowCard = await waitFor(() =>
      server.db
        .getTranscriptTail(bot.id, undefined, 30)
        .entries.find((e) => e.id.startsWith('apr-') && (e as { requestId?: string }).requestId === String(wAllow.subagentId)),
    );
    await server.kernel.resolveApproval({ agentId: bot.id, entryId: allowCard.id, decision: 'allow' });
    const allowRes = await server.kernel.awaitSubagent(String(wAllow.subagentId), 5000, bot.id);
    await server.kernel.drainAgent(bot.id);
    expect(allowRes?.status).toBe('done');
    expect(allowRes?.result).toContain('ran-once');
    expect(execSpy).toHaveBeenCalledTimes(1);

    // 2. Deny returns clean error without executing tool
    phase = 'deny';
    execSpy.mockClear();
    const wDeny = await server.kernel.dispatchWorkerTask({
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      userId: admin.id,
      prompt: 'Run echo denied-test',
      subagentType: 'generalPurpose',
      background: true,
    });
    const denyCard = await waitFor(() =>
      server.db
        .getTranscriptTail(bot.id, undefined, 30)
        .entries.find((e) => e.id.startsWith('apr-') && (e as { requestId?: string }).requestId === String(wDeny.subagentId)),
    );
    await server.kernel.resolveApproval({ agentId: bot.id, entryId: denyCard.id, decision: 'deny' });
    const denyRes = await server.kernel.awaitSubagent(String(wDeny.subagentId), 5000, bot.id);
    await server.kernel.drainAgent(bot.id);
    expect(denyRes?.status).toBe('done');
    expect(denyRes?.result).toContain('User denied approval');
    expect(execSpy).not.toHaveBeenCalled();

    // 3. Even with localToolPermission: 'always', highRiskCommandApprovalEnabled forces approval bubbling in workers
    phase = 'highrisk';
    server.db.setHostSettings(admin.id, 'admin', {
      dualBrainFrontdesk: true,
      localToolPermission: 'always',
      highRiskCommandApprovalEnabled: true,
    });
    const wRisk = await server.kernel.dispatchWorkerTask({
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      userId: admin.id,
      prompt: 'Clean important data',
      subagentType: 'generalPurpose',
      background: true,
    });
    const riskCard = await waitFor(() =>
      server.db
        .getTranscriptTail(bot.id, undefined, 30)
        .entries.find((e) => e.id.startsWith('apr-') && (e as { requestId?: string }).requestId === String(wRisk.subagentId)),
    );
    await server.kernel.resolveApproval({ agentId: bot.id, entryId: riskCard.id, decision: 'deny' });
    const riskRes = await server.kernel.awaitSubagent(String(wRisk.subagentId), 5000, bot.id);
    await server.kernel.drainAgent(bot.id);
    expect(riskRes?.status).toBe('done');
    expect(riskRes?.result).toContain('User denied approval');
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('distinguishes pure stop from pivot directive while background worker is running', async () => {
    expect(isPureStopOnlyMessage('停')).toBe(true);
    expect(isPureStopOnlyMessage('stop')).toBe(true);
    expect(isPureStopOnlyMessage('停一下，改成查 B')).toBe(false);
    expect(isPureStopOnlyMessage('stop and run tests instead')).toBe(false);

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-abort-pivot-'));
    tmpDirs.push(dataDir);
    const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
    servers.push(server);
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const bot = createTestAgent(server, admin.id, 'PivotBot');

    const abortSpy = vi.spyOn(server.kernel.subagents, 'abortSubagent').mockReturnValue(true);
    vi.spyOn(server.kernel.subagents, 'hasRunningSubagents').mockReturnValue(true);
    vi.spyOn(server.kernel.subagents, 'listRunningSubagents').mockReturnValue([
      {
        id: 'sub-run-1',
        parentAgentId: bot.id,
        conversationAgentId: bot.id,
        subagentType: 'generalPurpose',
        prompt: 'Old task A',
        status: 'running',
        startedAtMs: Date.now(),
        stepsCompleted: 1,
        background: true,
      },
    ]);
    const execTurnSpy = vi.spyOn(server.kernel as unknown as { executeTurn: () => Promise<void> }, 'executeTurn').mockResolvedValue(undefined);

    // Pure stop: aborts worker and does NOT enqueue a new turn
    server.kernel.sendPrompt({
      agentId: bot.id,
      userId: admin.id,
      clientNonce: 'pure-stop-1',
      prompt: '停',
    });
    await server.kernel.drainAgent(bot.id);
    expect(abortSpy).toHaveBeenCalledTimes(1);
    expect(execTurnSpy).not.toHaveBeenCalled();

    // Pivot instruction: aborts old worker AND enqueues a new turn to handle the redirect
    server.kernel.sendPrompt({
      agentId: bot.id,
      userId: admin.id,
      clientNonce: 'pivot-1',
      prompt: '停一下，改成查 B',
    });
    await server.kernel.drainAgent(bot.id);
    expect(abortSpy).toHaveBeenCalledTimes(2);
    expect(execTurnSpy).toHaveBeenCalledTimes(1);
  });

  it.skip('aligns buildWarmCompactionPrefix tool list with Dual-Brain mode and forwards recent turn images to non-forked workers', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cache-img-'));
    tmpDirs.push(dataDir);
    const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
    servers.push(server);
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const bot = createTestAgent(server, admin.id, 'CacheBot');
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'message',
      id: 'u-1',
      role: 'user',
      content: 'hello',
      isStreaming: false,
      timestampMs: Date.now() - 1000,
    });
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'send-message',
      id: 'a-1',
      streaming: false,
      message: { type: 'text', content: 'hi' },
      timestampMs: Date.now() - 500,
    });

    const getWarm = () =>
      (
        server.kernel as unknown as {
          buildWarmCompactionPrefix: (id: string) => { tools?: ToolSpec[] } | undefined;
        }
      ).buildWarmCompactionPrefix(bot.id);

    // Single-brain (default false) -> includes heavy tools like box_exec if box available
    server.db.setHostSettings(admin.id, 'admin', { dualBrainFrontdesk: false });
    const singleWarm = getWarm();
    expect(singleWarm?.tools).toBeDefined();

    // Dual-brain (true) -> matches FRONTDESK_SLIM_TOOLS (includes message_agent, excludes box_exec)
    server.db.setHostSettings(admin.id, 'admin', { dualBrainFrontdesk: true });
    const dualWarm = getWarm();
    const dualNames = (dualWarm?.tools ?? []).map((t) => t.name);
    expect(dualNames).toContain('message_agent');
    expect(dualNames).toContain('DispatchWorkerTask');
    expect(dualNames).not.toContain('box_exec');

    // Attach a real 1x1 PNG in the latest user turn and verify dispatchWorkerTask forwards initialImages
    const attDir = path.join(server.db.agentsDir, bot.id, 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    const imgPath = path.join(attDir, 'shot.png');
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    fs.writeFileSync(imgPath, tinyPng);
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'user-attachment',
      id: 'att-img-1',
      file_path: imgPath,
      file_name: 'shot.png',
      timestampMs: Date.now(),
    });
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'message',
      id: 'u-img-1',
      role: 'user',
      content: '照这张图改一下',
      isStreaming: false,
      timestampMs: Date.now() + 1,
    });

    const spySub = vi.spyOn(server.kernel as unknown as { executeSubagentLoop: (p: unknown) => unknown }, 'executeSubagentLoop').mockReturnValue({
      record: {
        id: 'sub-img-1',
        parentAgentId: bot.id,
        conversationAgentId: bot.id,
        subagentType: 'generalPurpose',
        prompt: 'Inspect image',
        status: 'running',
        startedAtMs: Date.now(),
        stepsCompleted: 0,
        background: true,
      },
      promise: Promise.resolve({ ok: true, result: 'done', subagentId: 'sub-img-1' }),
    });

    await server.kernel.dispatchWorkerTask({
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      userId: admin.id,
      prompt: 'Inspect image',
      subagentType: 'generalPurpose',
      background: true,
    });
    const callArg = spySub.mock.calls[0]?.[0] as { initialImages?: Array<{ mimeType: string; base64: string }> };
    expect(callArg.initialImages?.length).toBeGreaterThanOrEqual(1);
    expect(callArg.initialImages?.[0]?.mimeType).toBe('image/png');
  });
});
