import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_RESUME_ATTEMPTS,
  PENDING_WORK_SCOPE,
  PendingWorkLedger,
} from '../src/kernel/turn-continuity.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const mockServers: Array<{ close: () => Promise<void> }> = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(mockServers.splice(0).map((m) => m.close()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function startMockOpenAi(
  handler: (body: { messages: Array<{ role: string; content: unknown }> }, callIndex: number) =>
    | { text: string }
    | Promise<{ text: string }>,
) {
  let count = 0;
  return new Promise<{
    url: string;
    calls: Array<{ messages: Array<{ role: string; content: unknown }> }>;
    close: () => Promise<void>;
  }>((resolve) => {
    const calls: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    const srv = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(ch as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages: Array<{ role: string; content: unknown }>;
        };
        calls.push(body);
        const reply = await handler(body, ++count);
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: reply.text }, finish_reason: null }] })}\n\n`,
        );
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 10 } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      const close = () => new Promise<void>((r) => srv.close(() => r()));
      mockServers.push({ close });
      resolve({ url: `http://127.0.0.1:${addr.port}/v1`, calls, close });
    });
  });
}

function configureMockModel(server: HostServer, baseUrl: string) {
  server.db.saveModelConfig(
    {
      version: 1,
      providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl, apiKey: 'sk-mock-1234' }],
      profiles: [
        {
          id: 'prof-mock',
          name: 'MockModel',
          providerId: 'p-mock',
          model: 'mock-gpt',
          contextWindowTokens: 128_000,
          summaryThresholdTokens: 96_000,
        },
      ],
      defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
    },
    'ok',
    null,
  );
}

async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('waitFor timed out');
}

describe('Restart turn continuity & dangling tool-call repair', () => {
  it.each(['box_read_file', 'box_exec'])('repairs dangling %s rows and only resumes read-only work', async (toolName) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-restart-resume-'));
    tmpDirs.push(dataDir);

    const mock = await startMockOpenAi(() => ({
      text: 'Resumed and finished after Host restart!',
    }));

    // Boot #1: simulate a turn interrupted mid-tool-call (like hard SIGKILL or reboot)
    const server1 = createHostServer({ dataDir, port: 0, forceDemoLlm: false, recoveryResumeDelayMs: 10 });
    servers.push(server1);
    const admin = server1.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    configureMockModel(server1, mock.url);
    await server1.start(false);

    const now = Date.now();
    server1.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'user-pre-restart',
      role: 'user',
      content: 'Check Kaggle queue status and finish',
      timestampMs: now - 5000,
    });
    server1.db.appendTranscriptEntry('main', {
      kind: 'turn-started',
      id: 'ts-pre-restart',
      turnId: 'turn-pre',
      requestId: 'req-pre',
      timestampMs: now - 4900,
    });
    server1.db.appendTranscriptEntry('main', {
      kind: 'tool-call',
      id: 'tc-dangling-1',
      toolCallId: 'call_dangling_1',
      name: toolName,
      input: toolName === 'box_exec' ? { command: 'kaggle kernels status hongfaqiu/moss-image-api' } : { path: 'queue.txt' },
      status: 'running',
      requestId: 'req-pre',
      timestampMs: now - 4000,
    });
    server1.db.updateAgentFields('main', { isRunning: true });
    // Persist an in-flight turn from boot #1
    const oldKey = server1.kernel.pendingWorkLedger.beginTurn(
      'main',
      'turn-pre',
      'Check Kaggle queue status and finish',
      now - 4900,
      { userId: admin.id, role: 'parent', resumeAttempts: 0 },
    );
    server1.kernel.pendingWorkLedger.updateTurnProgress(oldKey, {
      lastActivity: toolName,
      toolCallCount: 2,
    });
    // Mark shutting down so stop() preserves the entry in SQLite
    server1.kernel.pendingWorkLedger.shuttingDown = true;
    await server1.stop();
    servers.pop();

    // Boot #2 on same dataDir with startScheduler=true (runs recoverInterruptedRuns + auto-resume)
    const server2 = createHostServer({ dataDir, port: 0, forceDemoLlm: false, recoveryResumeDelayMs: 10 });
    servers.push(server2);
    await server2.start(true);

    // Dangling tool-call repaired immediately on startup
    const repairedTc = server2.db.getTranscriptEntry('main', 'tc-dangling-1') as { status?: string } | null;
    expect(repairedTc?.status).toBe('error');
    const tailAfterBoot = server2.db.getTranscriptTail('main', undefined, 50).entries;
    const synthTr = tailAfterBoot.find(
      (e) => e.kind === 'tool-result' && (e as { toolCallId?: string }).toolCallId === 'call_dangling_1',
    ) as { isError?: boolean; output?: { interrupted?: boolean } } | undefined;
    expect(synthTr?.isError).toBe(true);
    expect(synthTr?.output?.interrupted).toBe(true);

    // Recovery turn-ended appended once
    const recEnded = tailAfterBoot.filter((e) => e.kind === 'turn-ended' && String(e.id).startsWith('te-rec-'));
    expect(recEnded).toHaveLength(1);

    if (toolName === 'box_exec') {
      await new Promise((r) => setTimeout(r, 120));
      expect(mock.calls).toHaveLength(0);
      expect(JSON.stringify(recEnded)).toContain('Auto-resume blocked');
      expect(server2.db.getAgentRecord('main')?.isRunning).toBe(false);
      return;
    }
    // Auto-resume fired and completed!
    await waitFor(() => mock.calls.length >= 1);
    await server2.kernel.drainAgent('main');
    const joinedPrompt = mock.calls[0]!.messages.map((m) => String(m.content ?? '')).join('\n');
    expect(joinedPrompt).toContain('[Host restarted — resume interrupted task]');
    expect(joinedPrompt).toContain('Check Kaggle queue status and finish');
    expect(joinedPrompt).toContain(toolName);

    const finalTail = server2.db.getTranscriptTail('main', undefined, 50).entries;
    expect(
      finalTail.some(
        (e) =>
          e.kind === 'send-message' &&
          (e as { message?: { content?: string } }).message?.content ===
            'Resumed and finished after Host restart!',
      ),
    ).toBe(true);
  });

  it.each(['intent', 'deferred', 'no-ledger'])('blocks %s before progress is recorded, including the legacy fallback', async (kind) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-restart-uncertain-'));
    tmpDirs.push(dataDir);
    const mock = await startMockOpenAi(() => ({ text: 'SHOULD NOT RUN' }));
    const first = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
    servers.push(first);
    const admin = first.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    configureMockModel(first, mock.url);
    await first.start(false);
    first.db.appendTranscriptEntry('main', {
      kind: 'message', id: 'user', role: 'user', content: 'Submit order', timestampMs: Date.now(),
    });
    first.db.updateAgentFields('main', { isRunning: true });
    if (kind !== 'no-ledger') {
      first.kernel.pendingWorkLedger.beginTurn('main', 'queued-1', 'Submit order', Date.now(), {
        requestId: 'req_1', userId: admin.id,
      });
    }
    const call = {
      conversationId: 'main', turnId: 'req_1:step-1', toolCallId: 'send', toolName: 'box_exec', args: {},
      execute: async () => { throw new Error('lost ack'); },
      isDeferred: () => kind === 'deferred',
    };
    await expect(first.kernel.toolJournal.run(call)).rejects.toThrow('lost ack');
    await first.stop();
    servers.pop();
    const second = createHostServer({ dataDir, port: 0, forceDemoLlm: false, recoveryResumeDelayMs: 5 });
    servers.push(second);
    await second.start(true);
    await new Promise((r) => setTimeout(r, 120));
    expect(mock.calls).toHaveLength(0);
    expect(second.db.getAgentRecord('main')?.isRunning).toBe(false);
    expect(JSON.stringify(second.db.getTranscriptTail('main').entries)).toContain('Auto-resume blocked');
    expect(second.kernel.toolJournal.getRecord('main', call.turnId, call.toolCallId)?.state)
      .toBe(kind === 'deferred' ? 'deferred' : 'intent');
  });

  it('resumes first admitted recovery immediately and backs off repeated rapid restarts inside the recovery timer', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-restart-timer-'));
    tmpDirs.push(dataDir);
    let releaseFirst!: () => void;
    const holdFirst = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const mock = await startMockOpenAi(async (_body, callIndex) => {
      if (callIndex === 1) {
        await holdFirst;
        return { text: 'Interrupted attempt' };
      }
      return { text: 'Delivered once' };
    });
    const boot = (recoveryResumeDelayMs: number) => {
      const host = createHostServer({ dataDir, port: 0, forceDemoLlm: false, recoveryResumeDelayMs });
      servers.push(host);
      return host;
    };
    const readPending = (host: HostServer) =>
      host.db.getJsonScope<{ pending: Array<{ resumeAttempts?: number; admitted?: boolean }> }>(
        PENDING_WORK_SCOPE,
        { pending: [] },
      ).pending;

    try {
      const first = boot(5000);
      const admin = first.auth.setupFirstRun({ username: 'admin', password: 'password123' });
      configureMockModel(first, mock.url);
      await first.start(false);
      const pending = first.kernel.pendingWorkLedger.stageAdmittedTurn('main', admin.id, 'Finish this', Date.now());
      pending.commit();
      await first.stop();
      servers.pop();

      // First recovery after crash (resumeAttempts === 0) fires immediately despite the 5s timer.
      const startedAt = Date.now();
      const second = boot(5000);
      await second.start(true);
      await waitFor(() => mock.calls.length === 1, 2000);
      expect(Date.now() - startedAt).toBeLessThan(2000);
      const afterFirstRecovery = readPending(second);
      expect(afterFirstRecovery).toHaveLength(1);
      expect(afterFirstRecovery[0]?.resumeAttempts).toBe(1);
      expect(afterFirstRecovery[0]?.admitted).toBe(true);
      await second.stop();
      servers.pop();

      // Three rapid restarts inside the grace window must keep waiting and never burn retry budget.
      for (let i = 0; i < 3; i++) {
        const rapid = boot(5000);
        await rapid.start(true);
        await new Promise((r) => setTimeout(r, 80));
        expect(mock.calls).toHaveLength(1);
        const retained = readPending(rapid);
        expect(retained).toHaveLength(1);
        expect(retained[0]?.resumeAttempts).toBe(1);
        expect(retained[0]?.admitted).toBe(true);
        await rapid.stop();
        servers.pop();
      }

      // Once a boot survives past the recovery delay, the pending obligation finishes cleanly.
      const finalBoot = boot(10);
      await finalBoot.start(true);
      await waitFor(() => mock.calls.length >= 2);
      await finalBoot.kernel.drainAgent('main');
      expect(mock.calls).toHaveLength(2);
      expect(JSON.stringify(mock.calls[1])).toContain('Finish this');
      expect(readPending(finalBoot)).toHaveLength(0);
    } finally {
      releaseFirst();
    }
  });

  it('skips auto-resume when resumeAttempts reached DEFAULT_MAX_RESUME_ATTEMPTS (crash-loop guard)', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-restart-guard-'));
    tmpDirs.push(dataDir);
    const mock = await startMockOpenAi(() => ({ text: 'SHOULD NOT RUN' }));

    const server1 = createHostServer({ dataDir, port: 0, forceDemoLlm: false, recoveryResumeDelayMs: 10 });
    servers.push(server1);
    const admin = server1.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    configureMockModel(server1, mock.url);
    await server1.start(false);

    server1.db.setJsonScope(PENDING_WORK_SCOPE, {
      version: 1,
      pending: [
        {
          agentId: 'main',
          kind: 'turn',
          workId: 'turn-loop',
          title: 'Crash looping task',
          prompt: 'Crash looping task',
          userId: admin.id,
          role: 'parent',
          resumeAttempts: DEFAULT_MAX_RESUME_ATTEMPTS,
          status: 'running',
          hostBootId: 'old-boot-id',
          markedAtMs: Date.now() - 2000,
          startedAtMs: Date.now() - 2000,
          lastProgressAtMs: Date.now() - 2000,
          lastSeenAtMs: Date.now() - 2000,
        },
      ],
    });
    await server1.stop();
    servers.pop();

    const server2 = createHostServer({ dataDir, port: 0, forceDemoLlm: false, recoveryResumeDelayMs: 10 });
    servers.push(server2);
    await server2.start(true);
    await new Promise((r) => setTimeout(r, 150));

    expect(mock.calls).toHaveLength(0);
    const tail = server2.db.getTranscriptTail('main', undefined, 20).entries;
    const ended = tail.find((e) => e.kind === 'turn-ended') as { error?: string } | undefined;
    expect(ended?.error).toContain(`Auto-resume skipped after ${DEFAULT_MAX_RESUME_ATTEMPTS} attempts`);
  });

  it('preserves queued turn in ledger across graceful shutdown and does not duplicate turn-ended', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-restart-queued-'));
    tmpDirs.push(dataDir);
    const mock = await startMockOpenAi(() => ({ text: 'Queued task resumed!' }));

    const server1 = createHostServer({ dataDir, port: 0, forceDemoLlm: false, recoveryResumeDelayMs: 10 });
    servers.push(server1);
    const admin = server1.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    configureMockModel(server1, mock.url);
    await server1.start(false);

    // Pre-register a queued turn and simulate graceful shutdown having already written turn-ended
    const ledger = new PendingWorkLedger(server1.db, 'graceful-boot-1');
    const qKey = ledger.beginTurn('main', 'queued-abc', 'Finish queued follow-up', Date.now() - 1000, {
      userId: admin.id,
      role: 'parent',
      resumeAttempts: 0,
    });
    ledger.shuttingDown = true;
    ledger.endTurn(qKey, { interrupted: true, reason: 'host-stop-queued' });
    server1.db.appendTranscriptEntry('main', {
      kind: 'turn-ended',
      id: 'te-graceful-1',
      status: 'interrupted',
      durationMs: 1000,
      timestampMs: Date.now() - 500,
    });
    await server1.stop();
    servers.pop();

    const server2 = createHostServer({ dataDir, port: 0, forceDemoLlm: false, recoveryResumeDelayMs: 10 });
    servers.push(server2);
    await server2.start(true);

    await waitFor(() => mock.calls.length >= 1);
    await server2.kernel.drainAgent('main');
    const joined = mock.calls[0]!.messages.map((m) => String(m.content ?? '')).join('\n');
    expect(joined).toContain('Finish queued follow-up');
    const tail = server2.db.getTranscriptTail('main', undefined, 30).entries;
    // Graceful turn-ended was NOT duplicated by a synthetic te-rec-* row
    expect(tail.filter((e) => String(e.id).startsWith('te-rec-'))).toHaveLength(0);
  });
});
