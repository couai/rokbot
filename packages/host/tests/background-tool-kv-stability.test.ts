import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MANAGED_SHELL_CONTROL_TOOLS,
  MANAGED_SHELL_JOB_TOOLS,
  WORKER_CONTROL_TOOLS,
  partitionDeferredTools,
} from '../src/kernel/engine/deferred-tools.js';
import { createWorkerToolStep } from '../src/kernel/worker/execution.js';
import { WorkerSession } from '../src/kernel/worker/lifecycle.js';
import type { WorkerLoopDeps } from '../src/kernel/worker/types.js';
import type { WorkerContext } from '../src/kernel/worker/context.js';
import { messageDigest } from '../src/kernel/engine/context-cache-tracker.js';
import { sortToolsDeterministically } from '../src/kernel/providers/canonical-json.js';
import { DEMO_ONLY_TOOL_NAMES } from '../src/kernel/tools/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const mockServers: Array<{ close: () => Promise<void> }> = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.ROKBOT_AUTO_BG_TURN_HANDOFF;
  delete process.env.ROKBOT_AUTO_BG_TURN_STEPS;
  delete process.env.ROKBOT_AUTO_BG_TURN_MIN_ELAPSED_MS;
  delete process.env.ROKBOT_AUTO_BG_TURN_MS;
  delete process.env.ROKBOT_AUTO_BG_PROMOTE_ON_INTERJECT_MS;
  await Promise.allSettled(
    servers.splice(0).map(async (s) => {
      s.kernel.backgroundJobs.shutdownAll();
      await s.stop();
    }),
  );
  await Promise.allSettled(mockServers.splice(0).map((m) => m.close()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface RecordedChatBody {
  model: string;
  messages: Array<{ role: string; content: unknown; tool_calls?: unknown[]; tool_call_id?: string; name?: string }>;
  tools?: Array<{ type: string; function?: { name: string; [key: string]: unknown } }>;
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
      id: 'chatcmpl-text',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-text',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 16, total_tokens: 116 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function writeSseToolCalls(
  res: http.ServerResponse,
  toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>,
) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-tc',
      object: 'chat.completion.chunk',
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: toolCalls.map((toolCall, idx) => ({
              index: idx,
              id: toolCall.id,
              type: 'function',
              function: {
                name: toolCall.name,
                arguments: JSON.stringify(toolCall.arguments),
              },
            })),
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-tc',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function createTestServer(forceDemoLlm = true) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-bg-kv-'));
  tmpDirs.push(dataDir);
  const wsDir = path.join(dataDir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'a.txt'), 'alpha');
  fs.writeFileSync(path.join(wsDir, 'b.txt'), 'beta');
  const server = createHostServer({
    dataDir,
    port: 0,
    forceDemoLlm,
    boxMode: 'host',
    hostBoxWorkspaceDir: wsDir,
    hostBoxGuiEnabled: false,
  });
  servers.push(server);
  const admin = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'password123',
  });
  server.db.setHostSettings(admin.id, 'admin', {
    localToolPermission: 'always',
    autoReviewMode: 'off',
  });
  return { server, admin, wsDir };
}

function configureModel(server: HostServer, mockUrl: string) {
  server.db.saveModelConfig(
    {
      version: 1,
      providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mockUrl, apiKey: 'sk-test' }],
      profiles: [{ id: 'prof-main', name: 'Main', providerId: 'p-mock', model: 'main-model' }],
      defaultRoute: { profileId: 'prof-main', effort: 'default', fallbacks: [] },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    },
    'ok',
    null,
  );
}

describe('Background control tool KV stability & PR #693 worker interop', () => {
  it('offers all 5 MANAGED_SHELL_CONTROL_TOOLS from Turn 0 under 16,000 bytes when box_exec is allowed', () => {
    const { server, admin } = createTestServer();
    const all = server.kernel.tools
      .getToolsForAgent('main', { userId: admin.id })
      .filter((t) => !DEMO_ONLY_TOOL_NAMES.has(t.name));
    const active = partitionDeferredTools(all, new Set(), { managedShell: true }).activeTools;
    const names = active.map((t) => t.name);
    for (const toolName of MANAGED_SHELL_CONTROL_TOOLS) {
      expect(names).toContain(toolName);
    }
    const wire = sortToolsDeterministically(active, 'session').map((spec) => ({
      type: 'function',
      function: spec,
    }));
    expect(Buffer.byteLength(JSON.stringify(wire))).toBeLessThanOrEqual(16_000);

    const groupNames = partitionDeferredTools(all, new Set(), { managedShell: true, isGroup: true }).activeTools.map((t) => t.name);
    for (const toolName of MANAGED_SHELL_JOB_TOOLS) {
      expect(groupNames).toContain(toolName);
    }
    for (const toolName of WORKER_CONTROL_TOOLS) {
      expect(groupNames).not.toContain(toolName);
    }

    const dmNames = partitionDeferredTools(all, new Set(), { managedShell: true, isGroup: false }).activeTools.map((t) => t.name);
    for (const toolName of MANAGED_SHELL_CONTROL_TOOLS) {
      expect(dmNames).toContain(toolName);
    }
  });

  it('sets endAfterSendToUser without deliveredToUser or backgroundWakeSkip on suppressed silent SendToUser', async () => {
    const { server, admin } = createTestServer();
    const bot = server.db.listAllAgentRecords()[0]!;
    const ac = new AbortController();
    const ctx = {
      subagentId: 'sub-silent-end',
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      signal: ac.signal,
      drainSteers: () => [],
    };
    const deps = {
      db: server.db,
      workerActivity: {
        subagentLiveActivity: new Map(),
        workerChangedFiles: new Map(),
        backgroundWakeSkip: new Set<string>(),
      },
      pendingWorkLedger: {
        updateSubagentProgress: vi.fn(),
      },
      workingState: {
        observeToolOutcome: vi.fn(),
      },
      syncActiveProgress: vi.fn(),
      toolSpills: undefined,
      toolJournal: {
        run: async ({ execute }: { execute: () => Promise<unknown> }) => ({
          status: 'executed',
          value: await execute(),
        }),
      },
      tools: {
        isReadOnlyTool: () => false,
        checkAutoReview: () => ({ required: false, blocked: false, approvalType: 'none', actionSignature: '' }),
        execute: vi.fn(async () => ({
          output: { ok: true, suppressedSilent: true, endTurn: true },
        })),
      },
      turnAttachments: {
        collectVisionFrames: () => [],
        buildVisionObservationMessage: () => null,
      },
      results: {
        publishToolArtifacts: vi.fn(),
      },
    } as unknown as WorkerLoopDeps;

    const session = new WorkerSession(
      deps,
      {
        parentAgentId: bot.id,
        conversationAgentId: bot.id,
        userId: admin.id,
        prompt: 'silent check',
        subagentType: 'generalPurpose',
        background: true,
      },
      bot,
      bot,
      'main-model',
    );
    const context = {
      excludedTools: new Set<string>(),
      messages: [],
      modelSupportsVision: false,
      refreshTools: () => [],
      discover: vi.fn(),
    } as unknown as WorkerContext;

    const step = createWorkerToolStep(session, ctx, context, 0);
    await step.execute(
      [{ id: 'tc-silent-1', name: 'SendToUser', arguments: { message: 'silent ack' } }],
      [],
    );

    expect(session.deliveredToUser).toBe(false);
    expect(session.endAfterSendToUser).toBe(true);

    await session.finish(ctx, [], 'done');
    expect(deps.workerActivity.backgroundWakeSkip.has(ctx.subagentId)).toBe(false);
  });

  it('scopes checkWorkerStatus, messageWorker, and cancelWorker to conversationAgentId even for the same parentAgentId', async () => {
    const { server, admin } = createTestServer();
    const bot = server.db.listAllAgentRecords()[0]!;
    const groupConvId = 'group-conv-scoping';

    let releaseDm!: () => void;
    const dmBlocked = new Promise<void>((r) => {
      releaseDm = r;
    });
    const { record: dmWorker } = server.kernel.subagents.registerAndRun(
      {
        parentAgentId: bot.id,
        conversationAgentId: bot.id,
        subagentType: 'generalPurpose',
        prompt: 'DM secret worker',
        background: true,
      },
      async () => {
        await dmBlocked;
        return { ok: true, result: 'dm-done' };
      },
    );

    try {
      const groupStatusAll = server.kernel.checkWorkerStatus({
        parentAgentId: bot.id,
        conversationAgentId: groupConvId,
      });
      expect(groupStatusAll.workers).toEqual([]);

      const groupStatusExplicit = server.kernel.checkWorkerStatus({
        parentAgentId: bot.id,
        conversationAgentId: groupConvId,
        subagentId: dmWorker.id,
      });
      expect(groupStatusExplicit.workers).toEqual([]);

      const groupMsgImplicit = await server.kernel.messageWorker({
        parentAgentId: bot.id,
        conversationAgentId: groupConvId,
        userId: admin.id,
        message: 'steal implicit',
      });
      expect(groupMsgImplicit.ok).toBe(false);

      const groupMsgExplicit = await server.kernel.messageWorker({
        parentAgentId: bot.id,
        conversationAgentId: groupConvId,
        userId: admin.id,
        subagentId: dmWorker.id,
        message: 'steal explicit',
      });
      expect(groupMsgExplicit.ok).toBe(false);
      expect(groupMsgExplicit.error).toBe('forbidden');

      const groupCancelImplicit = server.kernel.cancelWorker({
        parentAgentId: bot.id,
        conversationAgentId: groupConvId,
      });
      expect(groupCancelImplicit).toEqual({ ok: false, status: 'not-running' });

      const groupCancelExplicit = server.kernel.cancelWorker({
        parentAgentId: bot.id,
        conversationAgentId: groupConvId,
        subagentId: dmWorker.id,
      });
      expect(groupCancelExplicit).toEqual({ ok: false, subagentId: dmWorker.id, status: 'not-running' });

      expect(server.kernel.subagents.getSubagent(dmWorker.id)?.status).toBe('running');
    } finally {
      releaseDm();
      await server.kernel.awaitSubagent(dmWorker.id, 5_000, bot.id);
    }
  });

  it('offers none of the 5 MANAGED_SHELL_CONTROL_TOOLS at Turn 0 when box_exec is denied (0 byte overhead)', () => {
    const { server, admin } = createTestServer();
    server.connectors.setBotToolPermissions('main', {
      tools: { box_exec: 'deny', await_shell: 'deny' },
    });
    const all = server.kernel.tools
      .getToolsForAgent('main', { userId: admin.id })
      .filter((t) => !DEMO_ONLY_TOOL_NAMES.has(t.name));
    const withManagedShell = partitionDeferredTools(all, new Set(), { managedShell: true }).activeTools;
    const withoutManagedShell = partitionDeferredTools(all, new Set(), { managedShell: false }).activeTools;

    for (const toolName of MANAGED_SHELL_CONTROL_TOOLS) {
      expect(withManagedShell.map((t) => t.name)).not.toContain(toolName);
      expect(withoutManagedShell.map((t) => t.name)).not.toContain(toolName);
    }

    const bytesManaged = Buffer.byteLength(
      JSON.stringify(sortToolsDeterministically(withManagedShell, 'session').map((s) => ({ type: 'function', function: s }))),
    );
    const bytesUnmanaged = Buffer.byteLength(
      JSON.stringify(sortToolsDeterministically(withoutManagedShell, 'session').map((s) => ({ type: 'function', function: s }))),
    );
    expect(bytesManaged).toBe(bytesUnmanaged);
  });

  it('keeps CheckWorkerStatus/MessageWorker/CancelWorker/StopBackgroundJob sticky after completion while ManagePlan deactivates on exit', () => {
    const { server } = createTestServer();
    const readHook = () => [...server.kernel.tools.getHooks().getActivatedDeferredToolsFn!('main')];
    const active = () => [...server.kernel.history.getEffectiveActivatedTools('main')];

    let hasWorkers = false;
    let hasJobs = false;
    vi.spyOn(server.db, 'getLiveWorkersForAgent').mockImplementation(() =>
      hasWorkers
        ? [{ id: 'sub-1', agentId: 'main', subagentType: 'generalPurpose', prompt: 'work', startedAtMs: Date.now() }]
        : [],
    );
    vi.spyOn(server.db, 'getLiveBackgroundJobsForAgent').mockImplementation(() =>
      hasJobs
        ? [{ jobId: 'job-1', command: 'echo hi', status: 'running', startedAtMs: Date.now(), exitCode: null }]
        : [],
    );

    expect(active()).toEqual([]);

    // Activate plan, workers, and background jobs
    server.kernel.planMode.enter('main');
    hasWorkers = true;
    hasJobs = true;
    // Read-only catalog hook must not pollute parent activated tools during worker/fork lookups.
    expect(readHook()).toEqual(['ManagePlan']);
    expect(active()).toEqual(
      expect.arrayContaining([
        'ManagePlan',
        'CheckWorkerStatus',
        'MessageWorker',
        'CancelWorker',
        'StopBackgroundJob',
      ]),
    );

    // Everything finishes / exits: ManagePlan deactivates, all 4 bg/worker control tools stay sticky
    server.kernel.planMode.exit('main');
    hasWorkers = false;
    hasJobs = false;
    const afterDone = active();
    expect(afterDone).not.toContain('ManagePlan');
    expect(afterDone).toEqual(
      expect.arrayContaining([
        'CheckWorkerStatus',
        'MessageWorker',
        'CancelWorker',
        'StopBackgroundJob',
      ]),
    );
    expect(readHook()).toEqual(afterDone);
  });

  it('keeps identical toolsDigest and toolsCount on every non-sidecar wire request across bg promotion, interjection, worker handoff, completion, and follow-up turn', async () => {
    process.env.ROKBOT_AUTO_BG_TURN_STEPS = '2';
    process.env.ROKBOT_AUTO_BG_TURN_MIN_ELAPSED_MS = '0';
    process.env.ROKBOT_AUTO_BG_PROMOTE_ON_INTERJECT_MS = '50';

    let interjectSentResolve!: () => void;
    const interjectStarted = new Promise<void>((r) => {
      interjectSentResolve = r;
    });
    let serverRef!: HostServer;
    let adminUserId = '';

    const mock = await startMockOpenAi((body, _idx, res) => {
      const s = JSON.stringify(body.messages);
      const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
      const lastUserText = String(lastUser?.content ?? '');

      // Sidecar requests have no tools
      if (!body.tools || body.tools.length === 0) {
        writeSseText(res, 'ok');
        return;
      }

      if (lastUserText.includes('Follow-up turn 2')) {
        writeSseText(res, 'TURN2_DONE');
        return;
      }
      if (lastUserText.includes('Mid-turn interjection')) {
        writeSseText(res, 'INTERJECT_ACK');
        return;
      }
      if (s.includes('[A background task just completed]') || s.includes('BG_JOB_DONE')) {
        writeSseText(res, 'WAKE_DONE');
        return;
      }
      if (!s.includes('tc_bg_1')) {
        writeSseToolCalls(res, [
          { id: 'tc_bg_1', name: 'box_exec', arguments: { command: 'sleep 0.25 && echo BG_JOB_DONE', background: false } },
        ]);
        // Trigger a mid-turn interjection right after box_exec starts so it auto-promotes
        setTimeout(() => {
          serverRef.kernel.sendPrompt({
            agentId: 'main',
            userId: adminUserId,
            clientNonce: 'interject-1',
            prompt: 'Mid-turn interjection',
          });
          interjectSentResolve();
        }, 40);
        return;
      }
      if (!s.includes('tc_read_2')) {
        writeSseToolCalls(res, [{ id: 'tc_read_2', name: 'box_read_file', arguments: { path: 'a.txt' } }]);
        return;
      }
      writeSseText(res, 'WORKER_DONE');
    });

    const { server, admin } = createTestServer(false);
    serverRef = server;
    adminUserId = admin.id;
    configureModel(server, mock.url);
    const bot = server.db.listAllAgentRecords()[0]!;

    // Turn 0
    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'turn-0', prompt: 'Start long job and read a.txt' });
    await interjectStarted;
    await server.kernel.drainAgent(bot.id);

    // Wait for any handed-off worker(s) and background shell job(s) to finish
    for (const w of server.kernel.listSubagents(bot.id).filter((sub) => sub.status === 'running')) {
      await server.kernel.awaitSubagent(w.id, 10_000, bot.id);
    }
    const deadline = Date.now() + 5_000;
    while (
      server.kernel.backgroundJobs.listJobs(bot.id).some((j) => j.status === 'running') &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await server.kernel.drainAgent(bot.id);

    // Follow-up Turn 2
    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'turn-2', prompt: 'Follow-up turn 2' });
    await server.kernel.drainAgent(bot.id);

    const toolRequests = mock.calls.filter((c) => Array.isArray(c.tools) && c.tools.length > 0);
    expect(toolRequests.length).toBeGreaterThanOrEqual(4);

    const digests = toolRequests.map((c) => ({
      toolsCount: c.tools!.length,
      toolsDigest: messageDigest(c.tools!),
      names: c.tools!.map((t) => t.function?.name ?? ''),
    }));

    const baseline = digests[0]!;
    for (const toolName of MANAGED_SHELL_CONTROL_TOOLS) {
      expect(baseline.names).toContain(toolName);
    }
    for (let i = 1; i < digests.length; i++) {
      expect(digests[i]!.toolsCount, `request ${i} toolsCount`).toBe(baseline.toolsCount);
      expect(digests[i]!.toolsDigest, `request ${i} toolsDigest`).toBe(baseline.toolsDigest);
    }
  }, 30_000);

  it('does not preempt an idle LLM sample on requestYield when canYieldHandoff returns false', () => {
    const { server } = createTestServer();
    const steer = server.kernel.turnSteer;
    const handle = steer.registerTurn('main');
    steer.setHadToolWork('main', handle);
    let preemptCalls = 0;
    steer.setIdleSamplePreempter('main', handle, () => {
      preemptCalls += 1;
      return true;
    });
    let allowHandoff = false;
    steer.setCanYieldHandoff('main', handle, () => allowHandoff);

    expect(steer.requestYield('main')).toEqual({ active: true, preemptedIdleSample: false });
    expect(preemptCalls).toBe(0);

    allowHandoff = true;
    expect(steer.requestYield('main')).toEqual({ active: true, preemptedIdleSample: true });
    expect(preemptCalls).toBe(1);

    steer.setCanYieldHandoff('main', handle, undefined);
    steer.unregisterTurn('main', handle);
  });
});
