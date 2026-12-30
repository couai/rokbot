import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildByteExactForkMessages,
  computeToolsSchemaDigest,
  FORK_PLACEHOLDER_RESULT,
  verifyForkPrefixParity,
} from '../src/kernel/engine/fork-prefix.js';
import {
  classifyRunningTurnInterjection,
  detectPhantomDispatchText,
  isIndependentNewTaskHeuristic,
} from '../src/kernel/engine/frontdesk-triage.js';
import {
  computeCodexSessionId,
  computeSessionPromptCacheKey,
} from '../src/kernel/providers/canonical-json.js';
import { BackgroundJobManager } from '../src/kernel/engine/background-jobs.js';
import { IdleCompactionScheduler } from '../src/kernel/engine/idle-compaction.js';
import {
  hasMicroCompactableBloat,
  microCompactTranscript,
} from '../src/kernel/engine/micro-compaction.js';
import { ToolSpillStore } from '../src/kernel/engine/tool-spill.js';
import type { ChatMessage, ToolSpec } from '../src/kernel/providers/types.js';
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

function createServerAndAdmin() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-v4-lazy-'));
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

interface RecordedChatBody {
  model: string;
  messages: Array<{ role: string; content: unknown; tool_calls?: unknown[]; tool_call_id?: string }>;
  tools?: Array<{ type: string; function?: { name: string; description?: string; parameters?: unknown } }>;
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
      usage: { prompt_tokens: 120, completion_tokens: 16, total_tokens: 136 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function writeSseDelayedText(res: http.ServerResponse, text: string, delayMs: number) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  const timer = setTimeout(() => {
    if (res.writableEnded) return;
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-delay',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-delay',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 12, total_tokens: 112 },
      })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  }, delayMs);
  res.on('close', () => clearTimeout(timer));
}

function writeSseToolCall(
  res: http.ServerResponse,
  toolCall: { id: string; name: string; arguments: Record<string, unknown> },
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
            tool_calls: [
              {
                index: 0,
                id: toolCall.id,
                type: 'function',
                function: {
                  name: toolCall.name,
                  arguments: JSON.stringify(toolCall.arguments),
                },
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
      id: 'chatcmpl-tc',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 150, completion_tokens: 24, total_tokens: 174 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

describe('RokBot Harness v4: Unified Adaptive Engine', () => {
  describe('1. Invariant 1 — Zero-Tax Fast Path', () => {
    it('makes a single-loop LLM call for simple prompts with full tools offered', async () => {
      const mock = await startMockOpenAi((_body, _idx, res) => {
        writeSseText(res, '你好！有什么可以帮你？');
      });
      const { server, admin } = createServerAndAdmin();
      server.db.saveModelConfig(
        {
          version: 1,
          providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-test' }],
          profiles: [{ id: 'prof-1', name: 'Main', providerId: 'p-mock', model: 'test-model' }],
          defaultRoute: { profileId: 'prof-1', effort: 'default', fallbacks: [] },
          botRoutes: {},
          botVoiceRoutes: {},
          scenarioRoutes: {},
        },
        'ok',
        null,
      );
      const bot = server.db.listAllAgentRecords()[0]!;

      server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'fast-adaptive', prompt: '你好' });
      await server.kernel.drainAgent(bot.id);
      const adaptiveCalls = mock.calls.length;
      const adaptiveToolCount = mock.calls[0]?.tools?.length ?? 0;

      expect(adaptiveCalls).toBe(1);
      expect(adaptiveToolCount).toBeGreaterThan(0);
    });
  });

  describe('3. Invariant 2 — Byte-Exact Prefix-Sharing Fork', () => {
    it('closes trailing unmatched toolCalls deterministically and preserves exact tool schema digest', () => {
      const parentTools: ToolSpec[] = [
        { name: 'ReadFile', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
        { name: 'Task', description: 'Spawn task', parameters: { type: 'object', properties: { prompt: { type: 'string' } } } },
      ];
      const parentMessages: ChatMessage[] = [
        { role: 'system', content: 'You are RokBot.' },
        { role: 'user', content: 'Check package.json and run tests.' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'tc_1', name: 'ReadFile', arguments: { path: 'package.json' } },
            { id: 'tc_2', name: 'Task', arguments: { prompt: 'Run audit' } },
          ],
        },
        { role: 'tool', toolCallId: 'tc_1', name: 'ReadFile', content: '{"name":"rokbot"}' },
      ];

      const forkMessages = buildByteExactForkMessages({
        parentMessages,
        taskPrompt: 'Analyze build scripts',
      });

      expect(forkMessages.length).toBe(parentMessages.length + 2);
      const closure = forkMessages[parentMessages.length]!;
      expect(closure.role).toBe('tool');
      expect(closure.toolCallId).toBe('tc_2');
      expect(closure.content).toBe(FORK_PLACEHOLDER_RESULT);
      expect(forkMessages[forkMessages.length - 1]!.role).toBe('user');

      const parity = verifyForkPrefixParity({
        parentMessages,
        forkMessages,
        parentTools,
        forkTools: [...parentTools],
      });
      expect(parity.parityOk).toBe(true);
      expect(parity.toolsParityOk).toBe(true);
      expect(parity.sharedPrefixCount).toBe(parentMessages.length);
      expect(parity.parentToolsDigest).toBe(computeToolsSchemaDigest(parentTools));

      // Mutating tools order breaks parity check
      const badParity = verifyForkPrefixParity({
        parentMessages,
        forkMessages,
        parentTools,
        forkTools: [parentTools[1]!],
      });
      expect(badParity.parityOk).toBe(false);
      expect(badParity.toolsParityOk).toBe(false);
    });

    it('seeds workerSentState and records lastForkParity.parityOk === true inside kernel fork loop', async () => {
      const mock = await startMockOpenAi((body, idx, res) => {
        if (idx === 0) {
          writeSseText(res, 'Parent context warmed.');
          return;
        }
        // Step 0 of forked subagent
        expect(body.messages[0]?.role).toBe('system');
        writeSseText(res, 'Forked subtask finished.');
      });
      const { server, admin } = createServerAndAdmin();
      server.db.saveModelConfig(
        {
          version: 1,
          providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-test' }],
          profiles: [{ id: 'prof-1', name: 'Main', providerId: 'p-mock', model: 'test-model' }],
          defaultRoute: { profileId: 'prof-1', effort: 'default', fallbacks: [] },
          botRoutes: {},
          botVoiceRoutes: {},
          scenarioRoutes: {},
        },
        'ok',
        null,
      );
      const bot = server.db.listAllAgentRecords()[0]!;

      // Warm parent prefix cache
      server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'warm-1', prompt: 'Hello parent' });
      await server.kernel.drainAgent(bot.id);

      const parentCall = mock.calls[0]!;
      const forkRes = await server.kernel.dispatchWorkerTask({
        parentAgentId: bot.id,
        conversationAgentId: bot.id,
        userId: admin.id,
        prompt: 'Inspect prefix parity',
        subagentType: 'generalPurpose',
        background: false,
      });
      expect(forkRes.ok).toBe(true);

      const ctx = server.kernel.inspectContext(bot.id, false);
      expect(ctx.lastForkParity).not.toBeNull();
      expect(ctx.lastForkParity?.parityOk).toBe(true);
      expect(ctx.lastForkParity?.toolsParityOk).toBe(true);

      // Verify actual HTTP wire payload shared exact system prompt and tool count with parent
      const forkCall = mock.calls[1]!;
      expect(forkCall.messages[0]?.content).toBe(parentCall.messages[0]?.content);
      expect(forkCall.tools?.map((t) => t.function?.name)).toEqual(
        parentCall.tools?.map((t) => t.function?.name),
      );
    });
  });

  describe('4. Invariant 3 — No Phantom Dispatch & 5-Way Running-Turn Interjection', () => {
    it('detects phantom dispatch promises accurately and classifies independent NEW_TASK heuristics', () => {
      expect(detectPhantomDispatchText('好的，我先去统计 MBP 上这个仓库的代码量，再告诉你结果。')).toBe(true);
      expect(detectPhantomDispatchText('上一条派出的统计任务没有真正跑起来，我重新派一次，随后立刻把结果发给你。')).toBe(true);
      expect(detectPhantomDispatchText("I'll go check the logs and get back to you shortly.")).toBe(true);
      expect(detectPhantomDispatchText('我看一下反重力那边几个任务现在的状态。')).toBe(true);
      expect(detectPhantomDispatchText('我拉取反重力最近会话的状态，查看具体卡在哪一步。')).toBe(true);
      expect(detectPhantomDispatchText('我查一下反重力那边的任务状态。')).toBe(true);
      expect(detectPhantomDispatchText('Let me check the current status of the Antigravity tasks.')).toBe(true);

      // Non-phantom replies
      expect(detectPhantomDispatchText('你是想统计包含测试代码还是只看业务代码？')).toBe(false);
      expect(detectPhantomDispatchText('统计结果如下：\n- host: 120k lines\n- web-ui: 80k lines')).toBe(false);
      expect(detectPhantomDispatchText('```ts\nconsole.log("hi");\n```')).toBe(false);
      expect(detectPhantomDispatchText('我查了一下，目前没有正在运行的任务。')).toBe(false);
      expect(detectPhantomDispatchText('我已经帮你查过了，状态正常。')).toBe(false);
      expect(detectPhantomDispatchText('我看一下午都在忙这个，没来得及。')).toBe(false);
      expect(detectPhantomDispatchText('在的，有什么需要我做的？')).toBe(false);

      // Independent NEW_TASK heuristics
      expect(isIndependentNewTaskHeuristic('另外帮我查一下今天的部署日志')).toBe(true);
      expect(isIndependentNewTaskHeuristic('Also check the latest git commit status')).toBe(true);
      expect(isIndependentNewTaskHeuristic('好了吗')).toBe(false);
      expect(isIndependentNewTaskHeuristic('停一下')).toBe(false);
      expect(isIndependentNewTaskHeuristic('另外改成用 sqlite 存储')).toBe(false);
      expect(isIndependentNewTaskHeuristic('晚安')).toBe(false);
    });

    it('retries once when model emits a phantom dispatch promise without calling tools', async () => {
      const mock = await startMockOpenAi((_body, idx, res) => {
        if (idx === 0) {
          writeSseText(res, '好的，我先去统计仓库的代码量，再告诉你结果。');
          return;
        }
        writeSseText(res, '直接回答：当前目录约有 42 个源码文件。');
      });
      const { server, admin } = createServerAndAdmin();
      server.db.saveModelConfig(
        {
          version: 1,
          providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-test' }],
          profiles: [{ id: 'prof-1', name: 'Main', providerId: 'p-mock', model: 'test-model' }],
          defaultRoute: { profileId: 'prof-1', effort: 'default', fallbacks: [] },
          botRoutes: {},
          botVoiceRoutes: {},
          scenarioRoutes: {},
        },
        'ok',
        null,
      );
      const bot = server.db.listAllAgentRecords()[0]!;

      server.kernel.sendPrompt({
        agentId: bot.id,
        userId: admin.id,
        clientNonce: 'phantom-1',
        prompt: '统计仓库代码量',
      });
      await server.kernel.drainAgent(bot.id);

      expect(mock.calls.length).toBeGreaterThanOrEqual(2);
      const entries = server.db.getTranscriptTail(bot.id, undefined, 20).entries;
      const replies = entries
        .filter((e) => e.kind === 'send-message')
        .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
      expect(replies.some((t) => t.includes('42 个源码文件'))).toBe(true);
      expect(replies.some((t) => t.includes('我先去统计仓库的代码量'))).toBe(false);
    });

    it('removes streaming unbacked-promise draft without leaving a ghost bubble on retry', async () => {
      const mock = await startMockOpenAi((_body, idx, res) => {
        if (idx === 0) {
          writeSseText(res, '稍后告诉你结果。');
          return;
        }
        writeSseText(res, '直接给出结论：构建已通过。');
      });
      const { server, admin } = createServerAndAdmin();
      server.db.saveModelConfig(
        {
          version: 1,
          providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-test' }],
          profiles: [{ id: 'prof-1', name: 'Main', providerId: 'p-mock', model: 'test-model' }],
          defaultRoute: { profileId: 'prof-1', effort: 'default', fallbacks: [] },
          botRoutes: {},
          botVoiceRoutes: {},
          scenarioRoutes: {},
        },
        'ok',
        null,
      );
      const bot = server.db.listAllAgentRecords()[0]!;
      server.kernel.sendPrompt({
        agentId: bot.id,
        userId: admin.id,
        clientNonce: 'unbacked-stream-1',
        prompt: '检查构建状态',
      });
      await server.kernel.drainAgent(bot.id);

      expect(mock.calls.length).toBeGreaterThanOrEqual(2);
      const entries = server.db.getTranscriptTail(bot.id, undefined, 20).entries;
      const replies = entries
        .filter((e) => e.kind === 'send-message')
        .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
      expect(replies).toEqual(['直接给出结论：构建已通过。']);
    });

    it('launches parallel forked worker for busy-turn NEW_TASK', async () => {
      const mock = await startMockOpenAi((_body, _idx, res) => {
        writeSseDelayedText(res, 'Task completed.', 250);
      });
      const { server, admin } = createServerAndAdmin();
      server.db.saveModelConfig(
        {
          version: 1,
          providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-test' }],
          profiles: [{ id: 'prof-1', name: 'Main', providerId: 'p-mock', model: 'test-model' }],
          defaultRoute: { profileId: 'prof-1', effort: 'default', fallbacks: [] },
          botRoutes: {},
          botVoiceRoutes: {},
          scenarioRoutes: {},
        },
        'ok',
        null,
      );
      const bot = server.db.listAllAgentRecords()[0]!;
      const dispatchSpy = vi.spyOn(server.kernel, 'dispatchWorkerTask');

      server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'busy-1', prompt: 'Running task 1' });
      await new Promise((r) => setTimeout(r, 30));
      server.kernel.sendPrompt({
        agentId: bot.id,
        userId: admin.id,
        clientNonce: 'busy-2',
        prompt: '另外帮我查一下今天的构建状态',
      });
      expect(dispatchSpy).toHaveBeenCalledTimes(1);
      expect(dispatchSpy.mock.calls[0]?.[0]).toMatchObject({
        fork: true,
        background: true,
      });
      await server.kernel.drainAgent(bot.id);
      await new Promise((r) => setTimeout(r, 300));
    });
  });

  describe('5. Invariant 4 — Auto-Background Promotion', () => {
    it('keeps fast commands inline, promotes slow commands cleanly, and respects short timeoutMs', async () => {
      const exited: string[] = [];
      const mgr = new BackgroundJobManager({
        onJobExited: (j) => exited.push(j.jobId),
      });

      // Fast command stays inline with zero job-table clutter
      const fast = await mgr.runWithAutoPromote({
        agentId: 'bot-1',
        command: 'echo hello-fast',
        promoteAfterMs: 1_500,
      });
      expect(fast.promoted).toBe(false);
      if (!fast.promoted) {
        expect(fast.exitCode).toBe(0);
        expect(fast.stdout.trim()).toBe('hello-fast');
      }
      expect(mgr.listJobs('bot-1')).toHaveLength(0);

      // Slow command promotes smoothly and scrubs secrets
      const slow = await mgr.runWithAutoPromote({
        agentId: 'bot-1',
        command: 'echo "secret=SUPER_SECRET_123"; sleep 0.35; echo "done-bg"',
        secretsToScrub: ['SUPER_SECRET_123'],
        promoteAfterMs: 100,
        timeoutMs: 5_000,
      });
      expect(slow.promoted).toBe(true);
      if (slow.promoted) {
        expect(slow.partialOutput).not.toContain('SUPER_SECRET_123');
        expect(mgr.listJobs('bot-1').some((j) => j.jobId === slow.job.jobId)).toBe(true);
        // Wait for background exit
        await new Promise((r) => setTimeout(r, 600));
        expect(exited).toContain(slow.job.jobId);
        const read = mgr.readJob('bot-1', slow.job.jobId);
        expect(read.ok).toBe(true);
        expect(read.output).toContain('done-bg');
        expect(read.output).not.toContain('SUPER_SECRET_123');
      }

      // Explicit short timeoutMs < promoteAfterMs times out inline instead of promoting
      const timedOut = await mgr.runWithAutoPromote({
        agentId: 'bot-1',
        command: 'sleep 5',
        timeoutMs: 1_000,
        promoteAfterMs: 3_000,
      });
      expect(timedOut.promoted).toBe(false);
      if (!timedOut.promoted) {
        expect(timedOut.killed).toBe(true);
        expect(timedOut.exitCode).toBe(-1);
      }

      mgr.shutdownAll();
    });
  });

  describe('6. Invariant 5 — Cache-Safe Zero-LLM Micro-Compaction', () => {
    it('archives older oversized tool results into ToolSpillStore while protecting recent turns and pairing', () => {
      const { server, admin, dataDir } = createServerAndAdmin();
      const bot = server.db.listAllAgentRecords()[0]!;
      const spillStore = new ToolSpillStore(path.join(dataDir, 'spills'));
      const bigPayload = `HEADER\n${'x'.repeat(2_600)}\nFOOTER_TOKEN_99`;

      // Turn 1 (old, with oversized tool call/result)
      server.db.appendTranscriptEntry(bot.id, { kind: 'message', role: 'user', content: 'Turn 1', timestampMs: 100 });
      server.db.appendTranscriptEntry(bot.id, { kind: 'tool-call', toolCallId: 'c1', name: 'box_exec', args: { cmd: 'cat big' }, timestampMs: 101 });
      server.db.appendTranscriptEntry(bot.id, { kind: 'tool-result', toolCallId: 'c1', output: bigPayload, timestampMs: 102 });

      // Turns 2..5 (recent 4 user turns — protected)
      for (let t = 2; t <= 5; t++) {
        server.db.appendTranscriptEntry(bot.id, { kind: 'message', role: 'user', content: `Turn ${t}`, timestampMs: t * 100 });
        server.db.appendTranscriptEntry(bot.id, { kind: 'tool-call', toolCallId: `c${t}`, name: 'box_exec', args: { cmd: 'ls' }, timestampMs: t * 100 + 1 });
        server.db.appendTranscriptEntry(bot.id, { kind: 'tool-result', toolCallId: `c${t}`, output: `RECENT_${t}_${'y'.repeat(1_800)}`, timestampMs: t * 100 + 2 });
      }

      expect(hasMicroCompactableBloat(server.db, bot.id, { keepRecentTurns: 4, minResultChars: 1_500, minToolSharePercent: 20 })).toBe(true);

      const res = microCompactTranscript({
        db: server.db,
        spillStore,
        agentId: bot.id,
        keepRecentTurns: 4,
        minResultChars: 1_500,
        minToolSharePercent: 20,
      });
      expect(res.compacted).toBe(true);
      expect(res.compactedEntries).toBe(1);
      expect(res.savedChars).toBeGreaterThan(2_000);
      expect(res.estimatedSavedTokens).toBeGreaterThan(100);

      const entries = server.db.getActiveTranscriptAfterSeq(bot.id, 0, 100, { excludeTurnMarkers: true });
      const oldResult = entries.find((e) => e.kind === 'tool-result' && (e as { toolCallId?: string }).toolCallId === 'c1') as { output?: { microCompacted?: boolean; spillId?: string } };
      expect(oldResult.output?.microCompacted).toBe(true);
      expect(typeof oldResult.output?.spillId).toBe('string');

      // Recover full archived payload from ToolSpillStore
      const recovered = spillStore.read(bot.id, oldResult.output!.spillId!, { tailLines: 5 });
      expect(recovered.ok).toBe(true);
      expect(recovered.content).toContain('FOOTER_TOKEN_99');

      // Recent turns stay untouched verbatim
      const recentResult = entries.find((e) => e.kind === 'tool-result' && (e as { toolCallId?: string }).toolCallId === 'c2') as { output?: string };
      expect(typeof recentResult.output).toBe('string');
      expect(recentResult.output).toContain('RECENT_2_');

      // Cold-window IdleCompactionScheduler gate
      const compactSpy = vi.fn(async () => true);
      const sched = new IdleCompactionScheduler(
        {
          isRunning: () => false,
          getContextWindowTokens: () => 128_000,
          getMinIdleMs: () => 60 * 60_000, // 1h cache TTL
          hasMicroCompactableBloat: () => true,
          compactAgent: compactSpy,
        },
        { idleMs: 5 * 60_000 },
      );
      sched.markActivity(bot.id, 10_000, 1_000);
      // Warm window (10m < 60m) -> must NOT compact
      expect(sched.shouldCompactAgent(bot.id, { now: 1_000 + 10 * 60_000 })).toBe(false);
      // Cold window (65m >= 60m) -> triggers micro-compaction
      expect(sched.shouldCompactAgent(bot.id, { now: 1_000 + 65 * 60_000 })).toBe(true);
      expect(admin.id).toBeTruthy();
    });
  });

  describe('7. Real-token hardening — onJobExited wakeup & running-job promise guard', () => {
    it('wakes parent via runHiddenTurn when background job finishes naturally, never on killed', async () => {
      const { server } = createServerAndAdmin();
      const bot = server.db.listAllAgentRecords()[0]!;
      const wakeupSpy = vi.spyOn(server.kernel, 'runHiddenTurn').mockResolvedValue(undefined as never);

      const jobOk = server.kernel.backgroundJobs.startJob({
        agentId: bot.id,
        command: 'echo JOB_WAKE_OK',
      });
      await new Promise((r) => setTimeout(r, 300));
      expect(wakeupSpy).toHaveBeenCalledTimes(1);
      expect(String(wakeupSpy.mock.calls[0]?.[2] ?? '')).toContain('JOB_WAKE_OK');
      expect(String(wakeupSpy.mock.calls[0]?.[2] ?? '')).toContain(jobOk.jobId);

      wakeupSpy.mockClear();
      const jobKill = server.kernel.backgroundJobs.startJob({
        agentId: bot.id,
        command: 'sleep 10',
      });
      server.kernel.backgroundJobs.stopJob(bot.id, jobKill.jobId);
      await new Promise((r) => setTimeout(r, 150));
      expect(wakeupSpy).not.toHaveBeenCalled();
    });

    it('suppresses false unbackedPromiseNudged when a background job is already running', async () => {
      const mock = await startMockOpenAi((_body, _idx, res) => {
        writeSseText(res, '正在处理中，完成后会马上告诉你结果。');
      });
      const { server, admin } = createServerAndAdmin();
      server.db.saveModelConfig(
        {
          version: 1,
          providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-test' }],
          profiles: [{ id: 'prof-1', name: 'Main', providerId: 'p-mock', model: 'test-model' }],
          defaultRoute: { profileId: 'prof-1', effort: 'default', fallbacks: [] },
          botRoutes: {},
          botVoiceRoutes: {},
          scenarioRoutes: {},
        },
        'ok',
        null,
      );
      const bot = server.db.listAllAgentRecords()[0]!;
      vi.spyOn(server.kernel, 'runHiddenTurn').mockResolvedValue(undefined as never);

      const runningJob = server.kernel.backgroundJobs.startJob({
        agentId: bot.id,
        command: 'sleep 5',
      });
      try {
        server.kernel.sendPrompt({
          agentId: bot.id,
          userId: admin.id,
          clientNonce: 'bg-promise-1',
          prompt: '进展怎么样',
        });
        await server.kernel.drainAgent(bot.id);
        expect(mock.calls).toHaveLength(1);
      } finally {
        server.kernel.backgroundJobs.stopJob(bot.id, runningJob.jobId);
      }
    });
  });

  describe('8. Real-token bug regressions — fork cache key, 0ms NEW_TASK & multi-endpoint testProfile', () => {
    it('shares parent prompt_cache_key and codex sessionId when forkShareParentCache=true', () => {
      const parentMeta = { agentId: 'bot-1', botId: 'bot-1' };
      const forkMeta = { agentId: 'bot-1', botId: 'bot-1', subagentId: 'sub-xyz', forkShareParentCache: true };
      const isolatedMeta = { agentId: 'bot-1', botId: 'bot-1', subagentId: 'sub-xyz' };

      expect(computeSessionPromptCacheKey('codex/gpt-6.3-astra', 'sys', 'hi', forkMeta)).toBe(
        computeSessionPromptCacheKey('codex/gpt-6.3-astra', 'sys', 'hi', parentMeta),
      );
      expect(computeCodexSessionId('codex/gpt-6.3-astra', 'sys', 'hi', forkMeta)).toBe(
        computeCodexSessionId('codex/gpt-6.3-astra', 'sys', 'hi', parentMeta),
      );
      expect(computeSessionPromptCacheKey('codex/gpt-6.3-astra', 'sys', 'hi', isolatedMeta)).not.toBe(
        computeSessionPromptCacheKey('codex/gpt-6.3-astra', 'sys', 'hi', parentMeta),
      );
    });

    it('returns NEW_TASK in 0ms heuristic even when a slow decisionProvider is configured', async () => {
      const decideSpy = vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 200));
        return { label: 'APPEND_CONTEXT', providerKind: 'systemone-decision' as const, model: 'jev', latencyMs: 200 };
      });
      const res = await classifyRunningTurnInterjection({
        incomingText: '另外帮我用 box_exec 列出目录',
        activeTaskSummary: 'Running sleep 12',
        decisionProvider: { id: 'p', model: 'jev', kind: 'systemone-decision', decide: decideSpy },
        timeoutMs: 1200,
      });
      expect(res.kind).toBe('NEW_TASK');
      expect(res.source).toBe('heuristic');
      expect(decideSpy).not.toHaveBeenCalled();
    });

    it('routes chat models to /chat/completions and decision models to /decisions on providers with extraEndpoints.decision', async () => {
      const seenPaths: string[] = [];
      const srv = http.createServer((req, res) => {
        seenPaths.push(`${req.method} ${req.url}`);
        if (req.url === '/v1/chat/completions') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.write(
            `data: ${JSON.stringify({
              id: 't1',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        if (req.url === '/v1/systemone') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ decision: 'YES', label: 'YES', choice: 'YES' }));
          return;
        }
        res.writeHead(404).end();
      });
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
      const port = (srv.address() as { port: number }).port;
      mockServers.push({ close: () => new Promise<void>((r) => srv.close(() => r())) });

      const { server } = createServerAndAdmin();
      server.db.saveModelConfig(
        {
          version: 1,
          providers: [
            {
              id: 'p-multi',
              name: 'Multi',
              apiFormat: 'openai',
              baseUrl: `http://127.0.0.1:${port}/v1`,
              apiKey: 'sk-test',
              extraEndpoints: { decision: `http://127.0.0.1:${port}/v1/systemone` },
            },
          ],
          profiles: [
            { id: 'prof-chat', name: 'Chat', providerId: 'p-multi', model: 'codex/gpt-6.3-astra' },
            { id: 'prof-jev', name: 'JEV', providerId: 'p-multi', model: 'jev-latest' },
          ],
          defaultRoute: { profileId: 'prof-chat', effort: 'default', fallbacks: [] },
          botRoutes: {},
          botVoiceRoutes: {},
          scenarioRoutes: {},
        },
        'ok',
        null,
      );

      const chatRes = await server.router.testProfile({ profileId: 'prof-chat' });
      expect(chatRes.ok).toBe(true);
      expect(seenPaths.some((p) => p.includes('/v1/chat/completions'))).toBe(true);
      expect(seenPaths.some((p) => p.includes('/v1/systemone'))).toBe(false);

      seenPaths.length = 0;
      const jevRes = await server.router.testProfile({ profileId: 'prof-jev' });
      expect(seenPaths.some((p) => p.includes('/v1/systemone'))).toBe(true);
      expect(jevRes.statusCode === 200 || jevRes.ok === true).toBe(true);
    });
  });

  describe('9. P2 #7 — box_grep filesOnly NUL-delimited (--null), BusyBox fallback & truncation safety', () => {
    it('uses --null, splits on NUL, discards incomplete trailing record on truncated output, and falls back when --null is unsupported', async () => {
      const { server, admin } = createServerAndAdmin();
      const bot = server.db.listAllAgentRecords()[0]!;
      const execCalls: string[][] = [];
      const mockClient = {
        exec: vi.fn(async ({ cmd }: { cmd: string[] }) => {
          execCalls.push(cmd);
          if (cmd.includes('--null') && execCalls.length === 1) {
            return {
              exitCode: 0,
              stdout: 'dir/file with spaces.ts\0dir/second.ts\0dir/incomplete_trun',
              stderr: '',
              truncated: true,
            };
          }
          if (cmd.includes('--null')) {
            return { exitCode: 2, stdout: '', stderr: 'grep: unrecognized option: --null' };
          }
          return { exitCode: 0, stdout: 'dir/fallback.ts\n', stderr: '', truncated: false };
        }),
      };
      vi.spyOn(server.boxManager, 'getClientForAgent').mockReturnValue(mockClient as never);

      const resNull = await server.kernel.tools.execute(bot.id, admin.id, 'box_grep', {
        pattern: 'hello',
        path: '/workspace',
        filesOnly: true,
      });
      expect(resNull.isError).toBeFalsy();
      expect(execCalls[0]).toContain('--null');
      expect(resNull.output).toMatchObject({
        ok: true,
        matches: ['dir/file with spaces.ts', 'dir/second.ts'],
        truncated: true,
      });

      const resFallback = await server.kernel.tools.execute(bot.id, admin.id, 'box_grep', {
        pattern: 'hello',
        path: '/workspace',
        filesOnly: true,
      });
      expect(resFallback.isError).toBeFalsy();
      expect(execCalls[1]).toContain('--null');
      expect(execCalls[2]).not.toContain('--null');
      expect(execCalls[2]).toContain('-rlE');
      expect(resFallback.output).toMatchObject({
        ok: true,
        matches: ['dir/fallback.ts'],
        truncated: false,
      });
    });

    it('P2 #1: does not duplicate parent images via initialImages when fork is omitted (defaults to effectiveFork=true)', async () => {
      const { server, admin } = createServerAndAdmin();
      const bot = server.db.listAllAgentRecords()[0]!;
      const collectSpy = vi
        .spyOn((server.kernel as unknown as { turnAttachments: { collectRecentTurnImages: (id: string) => unknown[] } }).turnAttachments, 'collectRecentTurnImages')
        .mockReturnValue([{ mimeType: 'image/png', base64: 'ZmFrZQ==' }]);
      const execSpy = vi
        .spyOn((server.kernel as unknown as { workerLoop: { executeSubagentLoop: (p: Record<string, unknown>) => unknown } }).workerLoop, 'executeSubagentLoop')
        .mockReturnValue({
          record: { id: 'sub-test', status: 'running' },
          promise: Promise.resolve({ ok: true }),
        });
      await server.kernel.dispatchWorkerTask({
        parentAgentId: bot.id,
        conversationAgentId: bot.id,
        userId: admin.id,
        prompt: 'Inspect file',
        subagentType: 'generalPurpose',
      });
      expect(collectSpy).not.toHaveBeenCalled();
      expect(execSpy.mock.calls[0]?.[0]?.initialImages).toBeUndefined();
      expect(execSpy.mock.calls[0]?.[0]?.fork).toBe(true);
    });
  });
});
