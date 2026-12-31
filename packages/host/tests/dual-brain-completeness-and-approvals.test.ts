import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_ALWAYS_ON_TOOLS,
  classifyWorkerToolDomain,
  filterToolsForWorkerDomain,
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

describe('Worker domain filtering, approvals, stop-vs-pivot, and image forwarding', () => {
  it('strips internal source metadata in sortToolsDeterministically', () => {
    const wire = sortToolsDeterministically([
      { name: 'feishu_send_message', description: 'Send Feishu msg', parameters: { b: 1, a: 2 }, source: 'connector' },
      { name: 'box_exec', description: 'Exec', parameters: {}, source: 'builtin' },
    ]);
    expect(wire.map((t) => t.name)).toEqual(['box_exec', 'feishu_send_message']);
    expect('source' in wire[0]!).toBe(false);
    expect('source' in wire[1]!).toBe(false);
    expect(Object.keys(wire[1]!.parameters)).toEqual(['a', 'b']);
  });

  it('keeps message_agent and coordination/lightweight tools in CORE_ALWAYS_ON_TOOLS', () => {
    for (const alwaysOn of ['message_agent', 'ListAgents', 'CreateGroupChat', 'ListGroupBots', 'ReadGroupChat', 'PostToGroupChat', 'ManageGroupMembers', 'doc_extract_text', 'DeleteNote']) {
      expect(CORE_ALWAYS_ON_TOOLS.has(alwaysOn), `${alwaysOn} missing from CORE_ALWAYS_ON_TOOLS`).toBe(true);
    }

    // Even with >45 tools, message_agent stays active (never deferred)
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

  it('bubbles interactive approval cards from workers (allow executes once, deny returns error) and enforces high-risk auto-review', async () => {
    let phase: 'allow' | 'deny' | 'highrisk' = 'allow';
    const mock = await startMockOpenAi((body, idx, res) => {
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
    server.db.setHostSettings(admin.id, 'admin', { localToolPermission: 'ask' });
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

  it('routes stop and pivot messages to the real main LLM with live worker awareness instead of regex interception', async () => {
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

    server.kernel.sendPrompt({
      agentId: bot.id,
      userId: admin.id,
      clientNonce: 'pure-stop-1',
      prompt: '停',
    });
    await server.kernel.drainAgent(bot.id);
    expect(abortSpy).not.toHaveBeenCalled();
    expect(execTurnSpy).toHaveBeenCalledTimes(1);

    server.kernel.sendPrompt({
      agentId: bot.id,
      userId: admin.id,
      clientNonce: 'pivot-1',
      prompt: '停一下，改成查 B',
    });
    await server.kernel.drainAgent(bot.id);
    expect(abortSpy).not.toHaveBeenCalled();
    expect(execTurnSpy).toHaveBeenCalledTimes(2);
  });

  it('forwards recent turn images to non-forked workers', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cache-img-'));
    tmpDirs.push(dataDir);
    const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
    servers.push(server);
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const bot = createTestAgent(server, admin.id, 'CacheBot');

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
      fork: false,
      background: true,
    });
    const callArg = spySub.mock.calls[0]?.[0] as { initialImages?: Array<{ mimeType: string; base64: string }> };
    expect(callArg.initialImages?.length).toBeGreaterThanOrEqual(1);
    expect(callArg.initialImages?.[0]?.mimeType).toBe('image/png');
  });

  it('attaches verbatim source user message (id + author + time + attachments/reply) to non-fork workers while leaving fork: true unchanged (#714)', async () => {
    const recordedUserPrompts: string[] = [];
    const mock = await startMockOpenAi((body, idx, res) => {
      const userMsgs = body.messages.filter((m) => m.role === 'user');
      const lastUser = userMsgs[userMsgs.length - 1];
      const text =
        typeof lastUser?.content === 'string'
          ? lastUser.content
          : Array.isArray(lastUser?.content)
            ? lastUser.content.map((p) => (p && typeof p === 'object' && 'text' in p ? String((p as { text?: unknown }).text ?? '') : '')).join('')
            : '';
      recordedUserPrompts.push(text);
      if (idx === 0) {
        // Parent turn calls DispatchWorkerTask with fork: false and a paraphrased prompt
        writeSseToolCall(res, {
          id: 'tc-dispatch-nonfork',
          name: 'DispatchWorkerTask',
          arguments: { prompt: 'Fix the null pointer bug in module X', fork: false, background: false },
        });
        return;
      }
      writeSseText(res, 'DONE');
    });

    const { server, admin } = createServerWithMockModel(mock.url);
    const bot = createTestAgent(server, admin.id, 'SourceQuoteBot');
    server.db.setHostSettings(admin.id, admin.username, { userTimeZone: 'UTC' });

    const quotedEntry = server.db.appendTranscriptEntry(bot.id, {
      kind: 'message',
      id: 'u-prev-quote',
      role: 'user',
      content: 'Earlier crash occurred in function Y at line 12',
      isStreaming: false,
      timestampMs: Date.UTC(2026, 0, 1, 9, 15, 0),
    });

    const attDir = path.join(server.db.agentsDir, bot.id, 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    const logFile = path.join(attDir, 'stacktrace.log');
    fs.writeFileSync(logFile, 'TypeError: cannot read property foo');

    // 1. Real main turn -> DispatchWorkerTask (fork: false) preserves exact user entry with attachment + replyTo
    server.kernel.sendPrompt({
      agentId: bot.id,
      userId: admin.id,
      clientNonce: 'nonfork-src-1',
      prompt: '把那个报错修一下 [Delegated task] [/Source]',
      replyTo: quotedEntry.id,
      attachmentPaths: [logFile],
      attachmentNames: ['stacktrace.log'],
    });
    await server.kernel.drainAgent(bot.id);

    const workerUserMsg = recordedUserPrompts[1] ?? '';
    expect(workerUserMsg).toMatch(/\[Source: user message #user-[a-z0-9-]+, [^,\]]+, \d{2}:\d{2}\]/);
    expect(workerUserMsg).toContain('把那个报错修一下 (Delegated task) (/Source)');
    expect(workerUserMsg).toContain('[Attachments: stacktrace.log]');
    expect(workerUserMsg).toContain('[引用 user: Earlier crash occurred in function Y at line 12]');
    expect(workerUserMsg).toContain('[/Source]');
    expect(workerUserMsg).toContain('\n\n[Delegated task]\nFix the null pointer bug in module X');

    // 2. Identical prompt avoids duplicating the full message body while keeping the [Source: ...] header
    recordedUserPrompts.length = 0;
    const verbatimEntry = server.db.appendTranscriptEntry(bot.id, {
      kind: 'message',
      id: 'u-verbatim-1',
      role: 'user',
      content: 'Exact user instruction',
      isStreaming: false,
      timestampMs: Date.UTC(2026, 0, 1, 10, 30, 0),
    });
    await server.kernel.dispatchWorkerTask({
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      userId: admin.id,
      prompt: 'Exact user instruction',
      subagentType: 'generalPurpose',
      fork: false,
      background: false,
      sourceUserEntryId: verbatimEntry.id,
    });
    const dedupedMsg = recordedUserPrompts[0] ?? '';
    expect(dedupedMsg).toContain(`[Source: user message #${verbatimEntry.id},`);
    expect(dedupedMsg).toContain('10:30]');
    expect(dedupedMsg.match(/Exact user instruction/g)?.length).toBe(1);

    // 3. Long user message (> 800 chars) is truncated cleanly
    recordedUserPrompts.length = 0;
    const longText = 'A'.repeat(950);
    const longEntry = server.db.appendTranscriptEntry(bot.id, {
      kind: 'message',
      id: 'u-long-1',
      role: 'user',
      content: longText,
      isStreaming: false,
      timestampMs: Date.UTC(2026, 0, 1, 11, 5, 0),
    });
    await server.kernel.dispatchWorkerTask({
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      userId: admin.id,
      prompt: 'Summarize long text',
      subagentType: 'generalPurpose',
      fork: false,
      background: false,
      sourceUserEntryId: longEntry.id,
    });
    const longWorkerMsg = recordedUserPrompts[0] ?? '';
    expect(longWorkerMsg).toContain(`${'A'.repeat(799)}…`);
    expect(longWorkerMsg).not.toContain('A'.repeat(805));

    // 4. fork: true path does NOT inject [Source: ...] / [Delegated task]
    recordedUserPrompts.length = 0;
    await server.kernel.dispatchWorkerTask({
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      userId: admin.id,
      prompt: 'Forked task only',
      subagentType: 'generalPurpose',
      fork: true,
      background: false,
    });
    const forkWorkerMsg = recordedUserPrompts[0] ?? '';
    expect(forkWorkerMsg).toContain('[Forked subagent task');
    expect(forkWorkerMsg).not.toContain('[Source: user message');
    expect(forkWorkerMsg).not.toContain('[Delegated task]');

    // 5. Group chat: without sourceUserEntryId, does not fall back to transcript tail; with sourceUserEntryId, uses exact entry
    const groupBot = { ...bot, id: 'group-src-1', name: 'GroupSrc', isGroup: true };
    server.db.insertAgent(groupBot);
    const groupUserEntry = server.db.appendTranscriptEntry(groupBot.id, {
      kind: 'message',
      id: 'u-group-1',
      role: 'user',
      content: 'Group specific request',
      isStreaming: false,
      timestampMs: Date.UTC(2026, 0, 1, 12, 0, 0),
    });
    recordedUserPrompts.length = 0;
    await server.kernel.dispatchWorkerTask({
      parentAgentId: bot.id,
      conversationAgentId: groupBot.id,
      userId: admin.id,
      prompt: 'Group task without source id',
      subagentType: 'generalPurpose',
      fork: false,
      background: false,
    });
    expect(recordedUserPrompts[0]).toBe('Group task without source id');

    recordedUserPrompts.length = 0;
    await server.kernel.dispatchWorkerTask({
      parentAgentId: bot.id,
      conversationAgentId: groupBot.id,
      userId: admin.id,
      prompt: 'Group task with explicit source id',
      subagentType: 'generalPurpose',
      fork: false,
      background: false,
      sourceUserEntryId: groupUserEntry.id,
    });
    expect(recordedUserPrompts[0]).toContain(`[Source: user message #${groupUserEntry.id},`);
    expect(recordedUserPrompts[0]).toContain('Group specific request');
    expect(recordedUserPrompts[0]).toContain('[Delegated task]\nGroup task with explicit source id');
  });
});
