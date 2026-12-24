import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import {
  buildPendingToolBatch,
  checkForAgentMessageLooping,
  createLoopReminderMessage,
  drainPendingWrites,
  executeToolBatch,
  FireAndForgetCheckpointWrites,
  parseParkedBatch,
  pendingToolCallsHash,
  runWithSuspendableTimeout,
  serializeParkedBatch,
  SingleMessageLoopDetector,
  STOPPED_RESULT,
  SubagentRuntime,
  SummarizationOrchestrator,
  ToolTimeoutSuspension,
  TurnStateHandle,
  validatePendingToolContractIdentity,
} from '../src/kernel/engine/index.js';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

function makeMockChatServer(
  handler: (body: {
    model?: string;
    messages: Array<{ role: string; content: unknown; tool_calls?: unknown[]; tool_call_id?: string }>;
  }) => {
    text?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
    finishReason?: 'stop' | 'tool_calls' | 'length';
    delayMs?: number;
  },
) {
  return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    const srv = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(ch as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          model?: string;
          messages: Array<{ role: string; content: unknown; tool_calls?: unknown[]; tool_call_id?: string }>;
        };
        const out = handler(body);
        if (out.delayMs && out.delayMs > 0) {
          await new Promise((r) => setTimeout(r, out.delayMs));
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        if (out.text !== undefined && out.text.length > 0) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: out.text }, finish_reason: null }] })}\n\n`);
        }
        if (out.toolCalls && out.toolCalls.length > 0) {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: out.toolCalls.map((tc, idx) => ({
                      index: idx,
                      id: tc.id,
                      type: 'function',
                      function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                    })),
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: out.finishReason ?? 'tool_calls' }] })}\n\n`,
          );
        } else {
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: out.finishReason ?? 'stop' }] })}\n\n`,
          );
        }
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 10 } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404).end();
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise<void>((r) => srv.close(() => r())),
      });
    });
  });
}

describe('Trimmed @anysphere/agent + grok-bot-harness Engine Port (7891cb0 + f998b54)', () => {
  const servers: HostServer[] = [];
  const tempDirs: string[] = [];
  const mockServers: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) await s.stop();
    for (const m of mockServers.splice(0)) await m.close();
    for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  async function bootServer(opts: { baseUrl?: string; demoLlm?: boolean } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-eng-'));
    tempDirs.push(dir);
    const server = createHostServer({
      dataDir: dir,
      port: 0,
      forceDemoLlm: opts.demoLlm ?? !opts.baseUrl,
      hostVersion: '0.1.11-test',
    });
    servers.push(server);
    server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'secret-pass-1234' });
    await server.start(false);
    const paired = server.auth.pair(
      { deviceName: 'EngineTest', platform: 'web', clientDeviceId: `web-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, password: 'secret-pass-1234' },
      server.url,
    );
    const client = new HostHttpClient({ baseUrl: server.url, token: paired.token });
    if (opts.baseUrl) {
      server.router.updateConfig({
        version: 1,
        providers: [
          {
            id: 'mock-llm',
            name: 'Mock OpenAI',
            apiFormat: 'openai',
            baseUrl: opts.baseUrl,
            apiKey: 'sk-test-mock',
          },
        ],
        profiles: [
          {
            id: 'mock-prof',
            name: 'Mock Profile',
            providerId: 'mock-llm',
            model: 'mock-gpt',
            contextWindowTokens: 64_000,
          },
        ],
        defaultRoute: { profileId: 'mock-prof', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      });
    }
    return { server, client, admin: paired.user, dir };
  }

  it('1. SingleMessageLoopDetector detects single-line and multi-line loops with stricter code-fence thresholds and no false positives', () => {
    const normal = new SingleMessageLoopDetector({ channel: 'response' });
    expect(normal.push('This is a normal technical explanation.\nSecond line with unique content.\nThird line done.\n')).toBe(false);
    expect(normal.check()).toBeNull();

    const single = new SingleMessageLoopDetector({ channel: 'response', bufferedSingleLineScan: true });
    const repeatedWord = 'looping-pattern-'.repeat(12);
    expect(single.push(repeatedWord)).toBe(true);
    const sInfo = single.check();
    expect(sInfo).not.toBeNull();
    expect(sInfo?.loopKind).toBe('single_message_single_line');
    expect(sInfo?.repetitions).toBeGreaterThanOrEqual(3);

    const multi = new SingleMessageLoopDetector({ channel: 'reasoning' });
    const block =
      'Step 1: checking the exact same condition over and over again.\n' +
      'Step 2: still seeing the exact same condition over and over again.\n';
    expect(multi.push(block + block)).toBe(true);
    const mInfo = multi.check();
    expect(mInfo?.loopKind).toBe('single_message_reasoning_multi_line');

    // Inside code fence, 2 repetitions of a multi-line block MUST NOT trigger (needs 3).
    const fenced = new SingleMessageLoopDetector({ channel: 'response' });
    const fencedText =
      '```ts\n' +
      'const alphaValueForTesting = computeSomething(123456);\n' +
      'const betaValueForTesting = computeSomethingElse(654321);\n' +
      'const alphaValueForTesting = computeSomething(123456);\n' +
      'const betaValueForTesting = computeSomethingElse(654321);\n' +
      '```\n';
    expect(fenced.push(fencedText)).toBe(false);
  });

  it('2. checkForAgentMessageLooping detects stuck cycles, honors noProgress & skippedRetryBudget, and builds loop reminders', () => {
    const stuckMsgs: ChatMessage[] = [
      { role: 'user', content: 'Find the config file' },
      { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'box_read_file', arguments: { path: '/a' } }] },
      { role: 'tool', toolCallId: 't1', name: 'box_read_file', content: 'ENOENT: missing' },
      { role: 'assistant', content: '', toolCalls: [{ id: 't2', name: 'box_read_file', arguments: { path: '/a' } }] },
      { role: 'tool', toolCallId: 't2', name: 'box_read_file', content: 'ENOENT: missing' },
      { role: 'assistant', content: '', toolCalls: [{ id: 't3', name: 'box_read_file', arguments: { path: '/a' } }] },
      { role: 'tool', toolCallId: 't3', name: 'box_read_file', content: 'ENOENT: missing' },
    ];
    const res = checkForAgentMessageLooping({
      currentMessages: stuckMsgs,
      isToolCall: true,
      minRepetitions: 3,
      shouldOnlyCheckToolArgs: true,
    });
    expect(res.loopDetected).toBe(true);
    expect(res.noProgress).toBe(true);
    expect(res.loopKind).toBe('multi_message_only_toolcall_args');

    const reminder = createLoopReminderMessage({ kind: res.loopKind, evidenceFingerprint: res.evidenceFingerprint });
    expect(reminder.role).toBe('user');
    expect(reminder.content).toContain('<system_reminder>');

    // Changing tool results mark noProgress: false
    const progressingMsgs: ChatMessage[] = [
      { role: 'user', content: 'Poll status' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'p1', name: 'box_read_file', arguments: { path: '/s' } }] },
      { role: 'tool', toolCallId: 'p1', name: 'box_read_file', content: 'progress: 10%' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'p2', name: 'box_read_file', arguments: { path: '/s' } }] },
      { role: 'tool', toolCallId: 'p2', name: 'box_read_file', content: 'progress: 50%' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'p3', name: 'box_read_file', arguments: { path: '/s' } }] },
      { role: 'tool', toolCallId: 'p3', name: 'box_read_file', content: 'progress: 90%' },
    ];
    const progRes = checkForAgentMessageLooping({
      currentMessages: progressingMsgs,
      isToolCall: true,
      minRepetitions: 3,
      shouldOnlyCheckToolArgs: true,
    });
    expect(progRes.loopDetected).toBe(true);
    expect(progRes.noProgress).toBe(false);

    // Exempt transient retry within skippedRetryBudget prevents premature loop trigger.
    const exemptRes = checkForAgentMessageLooping({
      currentMessages: stuckMsgs,
      isToolCall: true,
      minRepetitions: 3,
      shouldOnlyCheckToolArgs: true,
      isExemptToolResult: (txt) => txt.includes('ENOENT'),
      skippedRetryBudget: 1,
    });
    expect(exemptRes.loopDetected).toBe(false);
  });

  it('3. FireAndForgetCheckpointWrites drains pending writes & ToolTimeoutSuspension pauses countdown cleanly', async () => {
    const tracker = new FireAndForgetCheckpointWrites();
    let completed = false;
    tracker.track(
      new Promise<void>((resolve) => {
        setTimeout(() => {
          completed = true;
          resolve();
        }, 25);
      }),
    );
    const drainStatus = await drainPendingWrites(tracker, 500);
    expect(drainStatus).toBe('drained');
    expect(completed).toBe(true);

    // Suspend for longer than timeoutMs: must NOT abort while suspended.
    const suspension = new ToolTimeoutSuspension();
    const value = await runWithSuspendableTimeout(
      async (sig) => {
        const resume = suspension.suspend();
        await new Promise((r) => setTimeout(r, 90));
        expect(sig.aborted).toBe(false);
        resume();
        expect(sig.aborted).toBe(false);
        return 'ok-after-suspend';
      },
      { timeoutMs: 50, suspension },
    );
    expect(value).toBe('ok-after-suspend');
  });

  it('4. executeToolBatch runs contiguous read-only tools concurrently, emits in replay order, and treats mutating tools as barriers', async () => {
    const emittedOrder: string[] = [];
    const activeConcurrency: number[] = [];
    let currentInFlight = 0;

    const batch = await executeToolBatch<string>(
      [
        { id: 'c1', name: 'box_read_file', arguments: { path: '/1' } },
        { id: 'c2', name: 'box_read_file', arguments: { path: '/2' } },
        { id: 'c3', name: 'box_read_file', arguments: { path: '/3' } },
        { id: 'm1', name: 'box_write_file', arguments: { path: '/out', content: 'x' } },
      ],
      {
        maxConcurrency: 3,
        executeOne: async (tc) => {
          currentInFlight += 1;
          activeConcurrency.push(currentInFlight);
          // Force c1 to finish slowest so replay ordering is truly exercised.
          const delay = tc.id === 'c1' ? 50 : tc.id === 'c2' ? 10 : tc.id === 'c3' ? 20 : 5;
          await new Promise((r) => setTimeout(r, delay));
          currentInFlight -= 1;
          return {
            status: 'completed',
            outcome: {
              toolCall: tc,
              index: 0,
              result: `res:${tc.id}`,
              isError: false,
              classification: 'none',
            },
          };
        },
        onOutcome: (outcome) => {
          emittedOrder.push(outcome.toolCall.id);
        },
      },
    );

    expect(batch.paused).toBe(false);
    expect(Math.max(...activeConcurrency)).toBeGreaterThanOrEqual(2);
    expect(emittedOrder).toEqual(['c1', 'c2', 'c3', 'm1']);
  });

  it('5. PendingToolContract + AgentKernel.resolveApproval executes parked sibling calls and resumes LLM with zero dropped calls', async () => {
    // Unit-check FNV-1a hash + serialization + identity guard
    const parked = buildPendingToolBatch({
      requestId: 'req-1',
      speakerId: 'sp-1',
      userId: 'u-1',
      pausedToolCallId: 'tc-apr',
      remainingToolCalls: [{ id: 'tc-after', name: 'demo_calculator', arguments: { expression: '6*7' } }],
    });
    expect(parked.batchHash).toBe(pendingToolCallsHash([{ id: 'tc-apr' }, { id: 'tc-after' }]));
    const roundTripped = parseParkedBatch(serializeParkedBatch(parked));
    expect(roundTripped?.remainingCalls).toHaveLength(1);
    expect(
      validatePendingToolContractIdentity(roundTripped!.remainingCalls[0]!, {
        id: 'tc-after',
        name: 'demo_calculator',
        arguments: { expression: '6*7' },
      }),
    ).toEqual({ ok: true });

    let callCount = 0;
    const seenToolResults: Array<{ id?: string; content: unknown }> = [];
    const mock = await makeMockChatServer((body) => {
      callCount += 1;
      if (callCount === 1) {
        return {
          toolCalls: [
            { id: 'call-calc-1', name: 'demo_calculator', arguments: { expression: '2+3' } },
            { id: 'call-apr-1', name: 'request_approval', arguments: { toolName: 'box_exec', command: 'echo hi', reason: 'test gate' } },
            { id: 'call-calc-2', name: 'demo_calculator', arguments: { expression: '6*7' } },
          ],
        };
      }
      for (const m of body.messages) {
        if (m.role === 'tool') seenToolResults.push({ id: m.tool_call_id, content: m.content });
      }
      return { text: 'All three tool calls completed!' };
    });
    mockServers.push(mock);

    const { server, client } = await bootServer({ baseUrl: mock.url });
    const created = await client.createAgent({ name: 'ApprovalBatchBot', description: 'test' });
    const agentId = created.agent.id;

    await client.sendPrompt({ agentId, prompt: 'Run batch', clientNonce: 'nonce-batch-1' });
    await server.kernel.drainAgent(agentId);

    const transcript1 = server.db.getTranscriptTail(agentId, undefined, 100).entries;
    const aprCard = transcript1.find((e) => e.kind === 'send-message' && (e as { message?: { type?: string } }).message?.type === 'auto-review-approval');
    expect(aprCard?.id).toBeTruthy();

    await client.resolveApproval({ agentId, entryId: aprCard!.id!, decision: 'allow-once' });
    await server.kernel.drainAgent(agentId);

    const transcript2 = server.db.getTranscriptTail(agentId, undefined, 100).entries;
    // Zero raw "Approved (...): executed ..." bubbles
    const rawApprovedBubble = transcript2.find(
      (e) =>
        e.kind === 'send-message' &&
        String((e as { message?: { content?: string } }).message?.content ?? '').startsWith('Approved ('),
    );
    expect(rawApprovedBubble).toBeUndefined();

    // All 3 tool results must be present and passed back to the resumed LLM turn
    const ids = seenToolResults.map((r) => r.id);
    expect(ids).toContain('call-calc-1');
    expect(ids).toContain('call-apr-1');
    expect(ids).toContain('call-calc-2');
    const calc2 = seenToolResults.find((r) => r.id === 'call-calc-2');
    expect(String(calc2?.content)).toContain('42');
  });

  it('6. SubagentRuntime + AgentKernel + rpc.getSubagents supports async background spawn, steering, model pinning, await, and abort', async () => {
    let subStep = 0;
    const seenSteers: string[] = [];
    const mock = await makeMockChatServer((body) => {
      subStep += 1;
      for (const m of body.messages) {
        if (typeof m.content === 'string' && m.content.includes('[Steering instruction from parent]:')) {
          seenSteers.push(m.content);
        }
      }
      if (subStep === 1) {
        return {
          delayMs: 80,
          toolCalls: [{ id: 'sc-1', name: 'demo_calculator', arguments: { expression: '10+1' } }],
        };
      }
      return { text: `Subagent finished with steers=${seenSteers.length}` };
    });
    mockServers.push(mock);

    const { server, client } = await bootServer({ baseUrl: mock.url });
    const created = await client.createAgent({ name: 'ParentBot', description: 'orchestrator' });
    const agentId = created.agent.id;

    const bg = server.kernel.spawnBackgroundSubagent({
      parentAgentId: agentId,
      conversationAgentId: agentId,
      userId: created.agent.ownerUserId ?? 'admin',
      prompt: 'Compute carefully',
      subagentType: 'generalPurpose',
      maxSteps: 4,
    });
    expect(bg.status).toBe('running');

    const listedRunning = await client.request<{ items: Array<{ id: string; status: string; model?: string }> }>(
      'POST',
      '/api/getSubagents',
      { body: { id: agentId } },
    );
    expect(listedRunning.items.some((i) => i.id === bg.subagentId && i.status === 'running')).toBe(true);

    const steerRes = server.kernel.steerSubagent(bg.subagentId, 'Also verify result > 10');
    expect(steerRes.ok).toBe(true);
    expect(steerRes.queued).toBe(true);

    const outcome = await server.kernel.awaitSubagent(bg.subagentId, 5_000);
    expect(outcome?.status).toBe('done');
    expect(outcome?.result).toContain('steers=1');

    // Direct abort check on SubagentRuntime
    const rt = new SubagentRuntime();
    const { record, promise } = rt.registerAndRun(
      { parentAgentId: 'p1', conversationAgentId: 'p1', subagentType: 'generalPurpose', prompt: 'hang', background: true },
      async (ctx) => {
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return { ok: false, result: '', aborted: true };
      },
    );
    expect(rt.abortAllForParent('p1', 'cancelled')).toBe(1);
    const abortedOutcome = await promise;
    expect(abortedOutcome.status).toBe('aborted');
    expect(abortedOutcome.result).toBe(STOPPED_RESULT);
    expect(rt.getSubagent(record.id)?.status).toBe('aborted');
  });

  it('7. TurnStateHandle enforces bounded single length continuation and empty-response retry', async () => {
    const state = new TurnStateHandle({ maxSteps: 10 });
    expect(state.canRetryLengthTruncation('length', false)).toBe(true);
    state.recordLengthContinuation();
    expect(state.isContinued).toBe(true);
    expect(state.canRetryLengthTruncation('length', false)).toBe(false);

    expect(state.canRetryEmptyResponse('', false, 'stop', false)).toBe(true);
    state.recordEmptyResponseRetry();
    expect(state.canRetryEmptyResponse('', false, 'stop', false)).toBe(true);
    state.recordEmptyResponseRetry();
    expect(state.canRetryEmptyResponse('', false, 'stop', false)).toBe(false);

    // End-to-end auto-continuation on stopReason: 'length'
    let turnCall = 0;
    const mock = await makeMockChatServer((body) => {
      turnCall += 1;
      if (turnCall === 1) {
        return { text: 'Part 1 of answer...', finishReason: 'length' };
      }
      const last = body.messages[body.messages.length - 1];
      expect(String(last?.content ?? '')).toContain('exceeded the output token limit');
      return { text: 'Part 2 completed!', finishReason: 'stop' };
    });
    mockServers.push(mock);

    const { server, client } = await bootServer({ baseUrl: mock.url });
    const created = await client.createAgent({ name: 'ContinueBot', description: 'test' });
    await client.sendPrompt({ agentId: created.agent.id, prompt: 'Write long answer', clientNonce: 'nonce-len-1' });
    await server.kernel.drainAgent(created.agent.id);

    expect(turnCall).toBe(2);
    const tail = server.db.getTranscriptTail(created.agent.id, undefined, 20).entries;
    const replies = tail
      .filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
    expect(replies.some((r) => r.includes('Part 1'))).toBe(true);
    expect(replies.some((r) => r.includes('Part 2 completed!'))).toBe(true);
  });

  it('8. SummarizationOrchestrator reuses matching background summary, discards stale prefix, and tags isSummary', async () => {
    const orchestrator = new SummarizationOrchestrator();
    const entriesA = [
      { id: 'e1', kind: 'message', role: 'user', content: 'Build the engine module', timestampMs: 1 },
      { id: 'e2', kind: 'send-message', message: { content: 'Created abort-drain.ts' }, timestampMs: 2 },
    ];
    let llmCalls = 0;
    const started = orchestrator.maybeStartBackgroundSummarization({
      agentId: 'ag-1',
      entries: entriesA,
      estimatedTokens: 9_000,
      summaryThresholdTokens: 10_000,
      streamSummaryFn: async () => {
        llmCalls += 1;
        return 'Background summary A';
      },
    });
    expect(started).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(llmCalls).toBe(1);

    // Matching prefix reuses cached summary without extra LLM call
    const reused = await orchestrator.summarizeNow({
      agentId: 'ag-1',
      entries: entriesA,
      useLlm: true,
      streamSummaryFn: async () => {
        llmCalls += 1;
        return 'Should not be called';
      },
    });
    expect(reused.source).toBe('background_cache');
    expect(reused.summary).toBe('Background summary A');
    expect(reused.isSummary).toBe(true);
    expect(llmCalls).toBe(1);

    // Stale prefix is discarded and falls back cleanly in offline mode
    orchestrator.maybeStartBackgroundSummarization({
      agentId: 'ag-2',
      entries: entriesA,
      estimatedTokens: 9_000,
      summaryThresholdTokens: 10_000,
      streamSummaryFn: async () => 'Stale summary',
    });
    await new Promise((r) => setTimeout(r, 20));

    const entriesB = [
      ...entriesA,
      { id: 'e3', kind: 'message', role: 'user', content: 'New requirement added', timestampMs: 3 },
    ];
    const staleRes = await orchestrator.summarizeNow({
      agentId: 'ag-2',
      entries: entriesB,
      useLlm: false,
      tokensBefore: 1200,
    });
    expect(staleRes.source).toBe('fallback');
    expect(staleRes.summary).toContain('Compacted 3 entries');
    expect(staleRes.isSummary).toBe(true);
  });
});
