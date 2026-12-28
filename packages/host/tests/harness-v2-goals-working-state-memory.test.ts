import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { HostServer } from '../src/server/app.js';
import {
  evaluateCircuitBreaker,
  HybridMemoryEngine,
  RepeatToolReminderTracker,
  TurnVerificationTracker,
  type AgentGoalRecord,
} from '../src/kernel/engine/index.js';

function makeTmpDir(prefix = 'rokbot-hv2-m3-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockOpenAi(
  handler: (body: Record<string, unknown>, callIndex: number) => {
    text?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
    usage?: { prompt_tokens: number; completion_tokens: number };
  },
) {
  let idx = 0;
  const bodies: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      bodies.push(parsed);
      const reply = handler(parsed, idx++);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (reply.text) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply.text } }] })}\n\n`);
      }
      if (reply.toolCalls) {
        reply.toolCalls.forEach((tc, i) => {
          res.write(
            `data: ${JSON.stringify({
              choices: [{
                delta: {
                  tool_calls: [{
                    index: i,
                    id: tc.id,
                    type: 'function',
                    function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                  }],
                },
              }],
            })}\n\n`,
          );
        });
      }
      if (reply.usage) {
        res.write(`data: ${JSON.stringify({ choices: [], usage: reply.usage })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: reply.toolCalls?.length ? 'tool_calls' : 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return new Promise<{ url: string; bodies: Array<Record<string, unknown>>; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        bodies,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

async function bootServer(baseUrl: string) {
  const dir = makeTmpDir();
  const wsDir = path.join(dir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  const server = new HostServer({
    dataDir: dir,
    host: '127.0.0.1',
    port: 0,
    forceDemoLlm: false,
    boxMode: 'host',
    hostBoxWorkspaceDir: wsDir,
  });
  await server.start();
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  server.db.saveModelConfig({
    providers: [{
      id: 'prov-test',
      name: 'Test',
      apiFormat: 'openai',
      baseUrl,
      apiKey: 'test-key',
    }],
    profiles: [{
      id: 'prof-test',
      name: 'Test Profile',
      providerId: 'prov-test',
      model: 'mock-gpt',
      contextWindowTokens: 128_000,
    }],
    defaultRoute: { profileId: 'prof-test' },
  });
  server.router.reloadFromDb();
  return { server, dir, userId: admin.id };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe('harness v2 batch 3: goals, Ralph loop, working state, verification gate & hybrid memory', () => {
  it('enforces ManageGoal CAS, circuit breakers, and RunRalphLoop fresh worker handoffs', async () => {
    const baseGoal: AgentGoalRecord = {
      agentId: 'main',
      objective: 'Ship v2',
      acceptanceCriteria: 'All green',
      status: 'active',
      mode: 'same_session',
      roundsCompleted: 0,
      maxRounds: 5,
      tokensUsed: 0,
      maxTokenBudget: 1000,
      consecutiveNoProgress: 0,
      consecutiveErrors: 0,
      lastProgressFingerprint: 'fp-0',
      lastHandoff: '',
      blockCode: null,
      blockReason: null,
      version: 1,
      updatedAtMs: Date.now(),
    };
    expect(evaluateCircuitBreaker(baseGoal, { tokensDelta: 1200, progressFingerprint: 'fp-1' }).blockCode).toBe(
      'TOKEN_BUDGET_EXCEEDED',
    );
    expect(
      evaluateCircuitBreaker({ ...baseGoal, consecutiveNoProgress: 2 }, { progressFingerprint: 'fp-0' }).blockCode,
    ).toBe('NO_PROGRESS_STALL');
    expect(
      evaluateCircuitBreaker({ ...baseGoal, consecutiveErrors: 2 }, { hadError: true, progressFingerprint: 'fp-1' })
        .blockCode,
    ).toBe('CONSECUTIVE_ERRORS');
    expect(
      evaluateCircuitBreaker({ ...baseGoal, roundsCompleted: 4 }, { progressFingerprint: 'fp-1' }).blockCode,
    ).toBe('ROUND_LIMIT_REACHED');

    let round = 0;
    const mock = await createMockOpenAi((body) => {
      round += 1;
      const lastUser = String((body.messages as Array<{ role: string; content: string }>).slice(-1)[0]?.content ?? '');
      if (round === 1) {
        return {
          text: 'Round 1 finished step A; next step is B.',
          usage: { prompt_tokens: 80, completion_tokens: 15 },
        };
      }
      expect(lastUser).toContain('Round 1 finished step A');
      return {
        text: 'Step B verified. <goal_status>COMPLETED</goal_status>',
        usage: { prompt_tokens: 90, completion_tokens: 15 },
      };
    });
    cleanups.push(mock.close);
    const { server, dir, userId } = await bootServer(mock.url);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const created = await server.kernel.tools.execute('main', userId, 'ManageGoal', {
      action: 'create',
      objective: 'Migrate storage',
      maxRounds: 4,
    });
    const v1 = (created.output as { goal: { version: number } }).goal.version;
    const conflict = await server.kernel.tools.execute('main', userId, 'ManageGoal', {
      action: 'pause',
      expectedVersion: v1 + 99,
    });
    expect(conflict.isError).toBe(true);

    const ralph = await server.kernel.tools.execute('main', userId, 'RunRalphLoop', {
      objective: 'Finish A and B',
      maxRounds: 4,
    });
    expect(ralph.isError).toBeFalsy();
    const out = ralph.output as { ok: boolean; status: string; roundsCompleted: number };
    expect(out.ok).toBe(true);
    expect(out.status).toBe('completed');
    expect(out.roundsCompleted).toBe(2);
    // Worker 2 started fresh (only system + user prompt, no Worker 1 assistant turn)
    expect((mock.bodies[1]!.messages as Array<unknown>).length).toBe(2);
  });

  it('re-injects structured WorkingState after compaction and enforces VerificationGate + stepped repeat reminders', async () => {
    const mock = await createMockOpenAi(() => ({ text: 'ok' }));
    cleanups.push(mock.close);
    const { server, dir } = await bootServer(mock.url);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    server.kernel.workingState.observeToolOutcome('main', 'box_edit_file', { path: 'src/kernel/cache.ts' }, false);
    server.kernel.workingState.observeToolOutcome(
      'main',
      'box_exec',
      { command: 'pnpm test' },
      false,
      { exitCode: 0 },
    );
    const wsText = server.kernel.workingState.formatForPrompt('main');
    expect(wsText).toContain('src/kernel/cache.ts');
    expect(wsText).toContain('[PASS] `pnpm test`');

    // Verification gate nudges once after code edits without test command
    const gate = new TurnVerificationTracker();
    gate.recordToolCall('box_edit_file', { path: 'src/index.ts' }, false);
    const nudge1 = gate.shouldNudgeVerification({
      offeredToolNames: new Set(['box_exec']),
      remainingSteps: 5,
    });
    expect(nudge1).toContain('Verification check');
    expect(
      gate.shouldNudgeVerification({
        offeredToolNames: new Set(['box_exec']),
        remainingSteps: 5,
      }),
    ).toBeNull();

    // Stepped repeat-tool reminder at 3, 5, hard break at 8
    const rep = new RepeatToolReminderTracker();
    for (let i = 1; i <= 8; i++) {
      const r = rep.observe('WebSearch', { query: 'same' });
      if (i === 3 || i === 5) {
        expect(r.reminder).toContain(`${i} times`);
        expect(r.shouldBreak).toBe(false);
      } else if (i === 8) {
        expect(r.shouldBreak).toBe(true);
      } else {
        expect(r.reminder).toBeNull();
      }
    }
  });

  it('stops a repeated failed command after one advisory, while allowing changed output or recovery', () => {
    const tracker = new RepeatToolReminderTracker();
    const args = { command: 'check' };
    const failure = { exitCode: 1, stdout: '', stderr: 'missing input' };
    for (let n = 1; n <= 4; n++) {
      const result = tracker.observe('box_exec', args, { ...failure, durationMs: n });
      if (n === 3) expect(result.reminder).toContain('change your approach');
      expect(result.shouldBreak).toBe(n === 4);
    }
    for (const different of [undefined, { ...failure, stderr: 'other' }, { ...failure, killed: true }]) {
      tracker.reset();
      for (let n = 1; n <= 3; n++) tracker.observe('box_exec', args, failure);
      expect(tracker.observe('box_exec', args, different).shouldBreak).toBe(false);
      expect(tracker.observe('box_exec', args, failure).shouldBreak).toBe(false);
    }
  });

  it('indexes and ranks memories with HybridMemoryEngine (FTS5+bigram+recency), bounds prompt size, and auto-consolidates durable facts', async () => {
    const mock = await createMockOpenAi(() => ({ text: 'ok' }));
    cleanups.push(mock.close);
    const { server, dir, userId } = await bootServer(mock.url);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const mem = new HybridMemoryEngine(server.db);
    mem.upsertItem({
      scope: 'agent',
      ownerId: 'main',
      title: 'Deploy target',
      content: 'Always deploy Mac Mini host via launchctl dev.rokbot.host-v2',
      pinned: true,
    });
    mem.upsertItem({
      scope: 'user',
      ownerId: userId,
      title: 'Language',
      content: '用户偏好中文简洁回复和可点击文件链接',
      importance: 1.5,
    });
    const cnHits = mem.search({ agentId: 'main', userId, query: '中文简洁回复' });
    expect(cnHits.length).toBeGreaterThanOrEqual(1);
    expect(cnHits[0]?.content).toContain('中文简洁回复');

    const enHits = mem.search({ agentId: 'main', userId, query: 'launchctl mac mini' });
    expect(enHits.length).toBeGreaterThanOrEqual(1);
    expect(enHits[0]?.title).toBe('Deploy target');

    // Auto-consolidation captures explicit durable preferences and deduplicates
    const added1 = mem.consolidateTurnFacts({
      agentId: 'main',
      userId,
      userText: '记住以后所有报错都要附带完整的堆栈信息。',
    });
    expect(added1).toBe(1);
    const factHits = mem.search({ agentId: 'main', userId, query: '堆栈信息' });
    expect(factHits.length).toBe(1);

    // Bounded prompt formatter keeps oversized markdown within cap
    const longMd = Array.from({ length: 200 }, (_, i) => `- Entry ${i}: ${'detail '.repeat(12)}`).join('\n');
    const allItems = server.db.listMemoryItemsForOwners([{ scope: 'agent', ownerId: 'main' }], 100);
    const bounded = mem.formatBoundedPromptMemory(longMd, allItems, 1200);
    expect(bounded.length).toBeLessThanOrEqual(1250);
    expect(bounded).toContain('RecallMemory');
  });
});
