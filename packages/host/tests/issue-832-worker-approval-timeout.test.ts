import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Keep card TTL (20s) distinct from short (6s/10s) and long (60s) worker deadlines.
vi.hoisted(() => {
  process.env.ROKBOT_APPROVAL_CARD_TTL_MS = '20000';
});

import * as autoReview from '../src/kernel/auto-review.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.allSettled(
    servers.splice(0).map(async (s) => {
      s.kernel.backgroundJobs.shutdownAll();
      await s.stop();
    }),
  );
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function setupIsolatedHost() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-issue-832-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({
    dataDir,
    port: 0,
    forceDemoLlm: true,
    boxMode: 'host',
    hostBoxGuiEnabled: false,
    hostBoxWorkspaceDir: path.join(dataDir, 'workspace'),
  });
  servers.push(server);
  const admin = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'password123',
  });
  const candidate = server.router.resolveCandidates('main')[0]!;
  server.connectors.setBotToolPermissions('main', {
    defaultLevel: 'allow',
    tools: { WriteNote: 'ask', box_exec: 'ask' },
    connectors: {},
  });
  return { server, userId: admin.id, candidate };
}

function pendingApprovals(server: HostServer, agentId = 'main') {
  return server.db.db
    .prepare("SELECT * FROM approvals WHERE agent_id = ? AND status = 'pending' ORDER BY created_at_ms ASC")
    .all(agentId) as Array<Record<string, any>>;
}

function approvalRow(server: HostServer, agentId: string, entryId: string) {
  return server.db.db
    .prepare('SELECT * FROM approvals WHERE agent_id = ? AND entry_id = ?')
    .get(agentId, entryId) as Record<string, any> | undefined;
}

function cardBox(server: HostServer, agentId: string, entryId: string): Record<string, any> | undefined {
  const entry = server.db.getTranscriptEntry(agentId, entryId) as
    | { message?: { approval?: Record<string, any>; ask?: Record<string, any> } }
    | null;
  return entry?.message?.approval ?? entry?.message?.ask;
}

function seedMainPendingCard(server: HostServer, entryId: string, expiresAtMs: number): void {
  const now = Date.now();
  server.db.appendTranscriptEntry('main', {
    id: entryId,
    kind: 'send-message',
    streaming: false,
    requestId: `rq-${entryId}`,
    message: {
      type: 'auto-review-approval',
      title: 'Main chat command',
      approval: {
        requestId: `tc-${entryId}`,
        toolName: 'box_exec',
        title: 'Main chat command',
        subtitle: 'Requires approval',
        command: 'echo main-chat',
        reason: 'Main turn waiting on user',
        status: 'pending',
        expiresAtMs,
      },
    },
    timestampMs: now,
  });
  server.db.db
    .prepare(
      `INSERT INTO approvals (id, agent_id, entry_id, approval_type, tool_name, action_signature, tool_args_json, status, expires_at_ms, created_at_ms)
       VALUES (?, 'main', ?, 'auto-review-approval', 'box_exec', 'box_exec:main', '{}', 'pending', ?, ?)`,
    )
    .run(`apr-row-${entryId}`, entryId, expiresAtMs, now);
  server.db.updateAgentFields('main', { awaitingUserResponse: { kind: 'approval', entryId } });
}

async function advanceUntil(predicate: () => boolean, maxSteps = 50): Promise<void> {
  for (let i = 0; i < maxSteps; i++) {
    await vi.advanceTimersByTimeAsync(0);
    if (predicate()) return;
    await vi.advanceTimersByTimeAsync(1);
    if (predicate()) return;
  }
  throw new Error('Timed out under fake timers waiting for condition');
}

describe('Issue #832: worker approval wait bounded by min(remaining budget, approval TTL)', () => {
  it('1. bounds wait by remaining task budget when shorter than card TTL, cleans up all state/timers/listeners, releases slot, and rejects late allow', async () => {
    vi.useFakeTimers();
    const t0 = 1_700_000_000_000;
    vi.setSystemTime(t0);

    const { server, userId, candidate } = setupIsolatedHost();
    server.kernel.approvalExpiry.start();

    let llmCalls = 0;
    const executedTools: string[] = [];
    const origExecute = server.kernel.tools.execute.bind(server.kernel.tools);
    vi.spyOn(server.kernel.tools, 'execute').mockImplementation(async (...args) => {
      executedTools.push(args[2]);
      return origExecute(...args);
    });
    const hiddenTurns: Array<{ agentId: string; prompt: string }> = [];
    vi.spyOn(server.kernel as any, 'runHiddenTurn').mockImplementation(
      async (agentId: string, _userId: string, prompt: string) => {
        hiddenTurns.push({ agentId, prompt });
      },
    );

    vi.spyOn(server.router, 'streamWithFallback').mockImplementation(async function* (_agentId, req) {
      llmCalls += 1;
      const toolMsgs = req.messages.filter((m) => m.role === 'tool');
      if (toolMsgs.length === 0) {
        // Step 1 uses 4s of the 10s budget on a benign read-only tool, leaving 6s remaining.
        await new Promise((r) => setTimeout(r, 4_000));
        yield {
          candidate,
          event: { type: 'tool-call', call: { id: 'tc-read', name: 'ListNotes', arguments: {} } },
        } as const;
        yield { candidate, event: { type: 'done', stopReason: 'tool_calls' } } as const;
        return;
      }
      // Step 2 requests a tool requiring approval (remaining budget = 6s < 20s approval TTL).
      yield {
        candidate,
        event: {
          type: 'tool-call',
          call: { id: 'tc-write', name: 'WriteNote', arguments: { title: 'Secret', content: 'data' } },
        },
      } as const;
      yield { candidate, event: { type: 'done', stopReason: 'tool_calls' } } as const;
    });

    const addListenerSpy = vi.spyOn(AbortSignal.prototype, 'addEventListener');
    const removeListenerSpy = vi.spyOn(AbortSignal.prototype, 'removeEventListener');
    const timersBefore = vi.getTimerCount();

    const handle = (server.kernel as any).executeSubagentLoop({
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId,
      prompt: 'Step 1 read then Step 2 write requiring approval',
      subagentType: 'generalPurpose',
      background: true,
      bubbleApprovals: true,
      timeoutMs: 10_000,
    });

    // Advance 4s so step 1 finishes and step 2 emits the approval card at t0 + 4_000.
    await vi.advanceTimersByTimeAsync(4_000);
    await advanceUntil(() => pendingApprovals(server, 'main').length === 1);

    const rows = pendingApprovals(server, 'main');
    expect(rows).toHaveLength(1);
    const entryId = String(rows[0]!.entry_id);
    // Card expiresAtMs must be clamped to task deadline (t0 + 10_000), not t0 + 4_000 + 20_000.
    expect(rows[0]!.expires_at_ms).toBe(t0 + 10_000);
    expect(cardBox(server, 'main', entryId)?.expiresAtMs).toBe(t0 + 10_000);
    expect(server.kernel.subagents.listRunningSubagents('main')).toHaveLength(1);
    expect(server.db.getAgentRecord('main')!.awaitingUserResponse).toEqual({ kind: 'approval', entryId });

    // Just before remaining budget runs out (t0 + 9_999): still waiting, no execution.
    const elapsedMs = Date.now() - t0;
    await vi.advanceTimersByTimeAsync(9_999 - elapsedMs);
    expect(handle.record.status).toBe('running');
    expect(executedTools).toEqual(['ListNotes']);

    // Cross exact remaining budget (t0 + 10_000): must terminate immediately without waiting 20s card TTL.
    await vi.advanceTimersByTimeAsync(1);
    const outcome = await handle.promise;
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain('wall-clock timeout (10s)');
    expect(executedTools).toEqual(['ListNotes']);
    expect(llmCalls).toBe(2);

    // Slot released and session persisted as error.
    expect(server.kernel.subagents.listRunningSubagents('main')).toHaveLength(0);
    expect(server.kernel.pendingWorkLedger.listLiveWork('main')).toHaveLength(0);
    const sessionRow = server.db.getSubagentSession(handle.record.id);
    expect(sessionRow?.status).toBe('error');
    expect(sessionRow?.endedAtMs).toBe(t0 + 10_000);

    // Approval card, DB row, activity inbox, live activity, and waiters all cleaned up.
    expect(approvalRow(server, 'main', entryId)?.status).toBe('expired');
    expect(approvalRow(server, 'main', entryId)?.decision).toBe('expire');
    expect(cardBox(server, 'main', entryId)?.status).toBe('expired');
    expect(String(cardBox(server, 'main', entryId)?.reason ?? '')).toContain('wall-clock timeout');
    expect(server.db.getAgentRecord('main')!.awaitingUserResponse).toBeNull();
    expect(server.kernel.approvals.pendingSubagentApprovals.size).toBe(0);
    expect((server.kernel as any).subagentLiveActivity.size).toBe(0);
    const inboxItems = server.db.listActivityInbox(userId, { agentId: 'main', limit: 50 });
    expect(inboxItems.find((i) => i.kind === 'approval-needed')?.status).toBe('resolved');
    expect(inboxItems.filter((i) => i.kind === 'subagent-failed')).toHaveLength(1);
    expect(hiddenTurns).toHaveLength(1);

    // Every abort listener added on the worker signal was removed.
    const abortAdds = addListenerSpy.mock.calls.filter((c) => c[0] === 'abort').length;
    const abortRemoves = removeListenerSpy.mock.calls.filter((c) => c[0] === 'abort').length;
    expect(abortRemoves).toBeGreaterThanOrEqual(abortAdds);
    // Stop periodic sweeper interval and confirm no approval/worker timers remain leaked.
    server.kernel.approvalExpiry.stop();
    await vi.advanceTimersByTimeAsync(250);
    expect(vi.getTimerCount()).toBeLessThanOrEqual(timersBefore);

    // Late approval clicks after timeout must not execute tool, grant always-allow, or re-notify.
    await server.kernel.resolveApproval({ agentId: 'main', entryId, decision: 'allow-once' });
    await server.kernel.resolveApproval({ agentId: 'main', entryId, decision: 'always' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(executedTools).toEqual(['ListNotes']);
    expect(approvalRow(server, 'main', entryId)?.status).toBe('expired');
    expect(
      server.kernel.tools.checkAutoReview('main', userId, 'WriteNote', { title: 'Secret', content: 'data' }).required,
    ).toBe(true);
    expect(hiddenTurns).toHaveLength(1);
    expect(server.db.listActivityInbox(userId, { agentId: 'main', limit: 50 }).filter((i) => i.kind === 'subagent-failed')).toHaveLength(1);

    // New worker can immediately acquire the freed slot.
    const followUp = (server.kernel as any).executeSubagentLoop({
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId,
      prompt: 'Slot check',
      subagentType: 'generalPurpose',
      background: true,
      timeoutMs: 10_000,
    });
    expect(server.kernel.subagents.listRunningSubagents('main')).toHaveLength(1);
    server.kernel.cancelWorker({ parentAgentId: 'main', conversationAgentId: 'main', subagentId: followUp.record.id });
    await followUp.promise;
  });

  it('2. bounds wait by approval card TTL when shorter than task remaining budget and continues cleanly without auto-allowing', async () => {
    vi.useFakeTimers();
    const t0 = 1_700_000_100_000;
    vi.setSystemTime(t0);

    const { server, userId, candidate } = setupIsolatedHost();
    // Do NOT start approvalExpiry sweeper so waitForSubagentApproval's own TTL bound is directly verified.
    const executedTools: string[] = [];
    const origExecute = server.kernel.tools.execute.bind(server.kernel.tools);
    vi.spyOn(server.kernel.tools, 'execute').mockImplementation(async (...args) => {
      executedTools.push(args[2]);
      return origExecute(...args);
    });
    const hiddenTurns: string[] = [];
    vi.spyOn(server.kernel as any, 'runHiddenTurn').mockImplementation(async (_a: string, _u: string, prompt: string) => {
      hiddenTurns.push(prompt);
    });

    let toolResultSeen = '';
    vi.spyOn(server.router, 'streamWithFallback').mockImplementation(async function* (_agentId, req) {
      const toolMsgs = req.messages.filter((m) => m.role === 'tool');
      if (toolMsgs.length === 0) {
        yield {
          candidate,
          event: {
            type: 'tool-call',
            call: { id: 'tc-write', name: 'WriteNote', arguments: { title: 'TtlCard', content: 'body' } },
          },
        } as const;
        yield { candidate, event: { type: 'done', stopReason: 'tool_calls' } } as const;
        return;
      }
      toolResultSeen = String(toolMsgs[0]!.content ?? '');
      yield { candidate, event: { type: 'text', delta: 'Handled expired approval' } } as const;
      yield { candidate, event: { type: 'done', stopReason: 'stop' } } as const;
    });

    const handle = (server.kernel as any).executeSubagentLoop({
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId,
      prompt: 'Card TTL shorter than 60s task budget',
      subagentType: 'generalPurpose',
      background: true,
      bubbleApprovals: true,
      notifyOnComplete: true,
      timeoutMs: 60_000,
    });

    await advanceUntil(() => pendingApprovals(server, 'main').length === 1);
    const rows = pendingApprovals(server, 'main');
    expect(rows).toHaveLength(1);
    const entryId = String(rows[0]!.entry_id);
    // Card TTL is 20s (< 60s task budget).
    expect(rows[0]!.expires_at_ms).toBe(t0 + 20_000);

    // Advance 20s (card TTL expires while 40s task budget still remains).
    const remainingToTtl = (t0 + 20_000) - Date.now();
    await vi.advanceTimersByTimeAsync(remainingToTtl);
    const outcome = await handle.promise;
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome.ok).toBe(true);
    expect(outcome.result).toBe('Handled expired approval');
    expect(executedTools).toHaveLength(0);
    expect(toolResultSeen).toContain('"expired":true');
    expect(approvalRow(server, 'main', entryId)?.status).toBe('expired');
    expect(cardBox(server, 'main', entryId)?.status).toBe('expired');
    expect(server.kernel.approvals.pendingSubagentApprovals.size).toBe(0);
    expect(hiddenTurns).toHaveLength(1);

    // Late approval click after TTL expiry still does nothing.
    await server.kernel.resolveApproval({ agentId: 'main', entryId, decision: 'allow-once' });
    expect(executedTools).toHaveLength(0);
    expect(hiddenTurns).toHaveLength(1);
  });

  it('3. worker approval timeout does not affect unrelated main-chat or sibling worker approvals', async () => {
    vi.useFakeTimers();
    const t0 = 1_700_000_200_000;
    vi.setSystemTime(t0);

    const { server, userId, candidate } = setupIsolatedHost();
    seedMainPendingCard(server, 'apr-main-unrelated', t0 + 30_000);
    const executedTools: Array<{ name: string; args: Record<string, unknown> }> = [];
    const origExecute = server.kernel.tools.execute.bind(server.kernel.tools);
    vi.spyOn(server.kernel.tools, 'execute').mockImplementation(async (a, u, name, args, opts) => {
      executedTools.push({ name, args });
      return origExecute(a, u, name, args, opts);
    });
    vi.spyOn(server.kernel as any, 'runHiddenTurn').mockResolvedValue(undefined);

    vi.spyOn(server.router, 'streamWithFallback').mockImplementation(async function* (_agentId, req) {
      if (!req.metadata?.subagentId) {
        yield { candidate, event: { type: 'text', delta: 'MAIN-CHAT-OK' } } as const;
        yield { candidate, event: { type: 'done', stopReason: 'stop' } } as const;
        return;
      }
      const promptText = JSON.stringify(req.messages);
      const toolMsgs = req.messages.filter((m) => m.role === 'tool');
      if (toolMsgs.length === 0) {
        const tag = promptText.includes('WORKER-SHORT') ? 'SHORT' : 'LONG';
        yield {
          candidate,
          event: {
            type: 'tool-call',
            call: { id: `tc-${tag}`, name: 'WriteNote', arguments: { title: tag, content: tag } },
          },
        } as const;
        yield { candidate, event: { type: 'done', stopReason: 'tool_calls' } } as const;
        return;
      }
      yield { candidate, event: { type: 'text', delta: 'LONG-DONE' } } as const;
      yield { candidate, event: { type: 'done', stopReason: 'stop' } } as const;
    });

    const shortWorker = (server.kernel as any).executeSubagentLoop({
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId,
      prompt: 'WORKER-SHORT',
      subagentType: 'generalPurpose',
      background: true,
      bubbleApprovals: true,
      timeoutMs: 6_000,
    });
    const longWorker = (server.kernel as any).executeSubagentLoop({
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId,
      prompt: 'WORKER-LONG',
      subagentType: 'generalPurpose',
      background: true,
      bubbleApprovals: true,
      timeoutMs: 30_000,
    });

    await advanceUntil(() => pendingApprovals(server, 'main').length === 3);
    const pendingBefore = pendingApprovals(server, 'main');
    expect(pendingBefore).toHaveLength(3);
    const shortCard = String(pendingBefore.find((r) => String(r.tool_args_json).includes('SHORT'))!.entry_id);
    const longCard = String(pendingBefore.find((r) => String(r.tool_args_json).includes('LONG'))!.entry_id);

    // Timeout only shortWorker at 6s.
    const remainingToShort = (t0 + 6_000) - Date.now();
    await vi.advanceTimersByTimeAsync(remainingToShort);
    const shortOutcome = await shortWorker.promise;
    await vi.advanceTimersByTimeAsync(0);

    expect(shortOutcome.ok).toBe(false);
    expect(shortOutcome.error).toContain('wall-clock timeout');
    expect(approvalRow(server, 'main', shortCard)?.status).toBe('expired');

    // Unrelated main-chat approval and sibling longWorker approval are completely untouched.
    expect(approvalRow(server, 'main', 'apr-main-unrelated')?.status).toBe('pending');
    expect(cardBox(server, 'main', 'apr-main-unrelated')?.status).toBe('pending');
    expect(approvalRow(server, 'main', longCard)?.status).toBe('pending');
    expect(longWorker.record.status).toBe('running');
    const awaiting = server.db.getAgentRecord('main')!.awaitingUserResponse as { kind?: string; entryId?: string } | null;
    expect(awaiting?.kind).toBe('approval');
    expect(['apr-main-unrelated', longCard]).toContain(awaiting?.entryId);

    // Long worker can still be approved and finish normally.
    await server.kernel.resolveApproval({ agentId: 'main', entryId: longCard, decision: 'allow-once' });
    const longOutcome = await longWorker.promise;
    expect(longOutcome.ok).toBe(true);
    expect(longOutcome.result).toBe('LONG-DONE');
    expect(executedTools).toHaveLength(1);
    expect(executedTools[0]!.args.title).toBe('LONG');
    // Main-chat card is still pending until answered, and main conversation turns continue unaffected.
    expect(server.db.getAgentRecord('main')!.awaitingUserResponse).toEqual({
      kind: 'approval',
      entryId: 'apr-main-unrelated',
    });
    server.kernel.sendPrompt({
      agentId: 'main',
      userId,
      prompt: 'Main chat continues normally',
      clientNonce: 'main-chat-unaffected',
    } as never);
    await advanceUntil(() => !server.kernel.isAgentBusy('main'), 100);
    expect(approvalRow(server, 'main', 'apr-main-unrelated')?.status).toBe('pending');
    await server.kernel.resolveApproval({ agentId: 'main', entryId: 'apr-main-unrelated', decision: 'deny' });
    expect(approvalRow(server, 'main', 'apr-main-unrelated')?.status).toBe('denied');
    expect(server.db.getAgentRecord('main')!.awaitingUserResponse).toBeNull();
  });

  it('4. verifies normal approve/deny, stop, races, and single completion notification without leaks', async () => {
    vi.useFakeTimers();
    const t0 = 1_700_000_300_000;
    vi.setSystemTime(t0);

    const { server, userId, candidate } = setupIsolatedHost();
    const executedTools: string[] = [];
    const origExecute = server.kernel.tools.execute.bind(server.kernel.tools);
    vi.spyOn(server.kernel.tools, 'execute').mockImplementation(async (...args) => {
      executedTools.push(String((args[3] as { title?: string })?.title ?? args[2]));
      return origExecute(...args);
    });
    const hiddenTurns: string[] = [];
    vi.spyOn(server.kernel as any, 'runHiddenTurn').mockImplementation(async (_a: string, _u: string, prompt: string) => {
      hiddenTurns.push(prompt);
    });

    vi.spyOn(server.router, 'streamWithFallback').mockImplementation(async function* (_agentId, req) {
      if (!req.metadata?.subagentId) {
        yield { candidate, event: { type: 'text', delta: 'MAIN-CHAT-OK' } } as const;
        yield { candidate, event: { type: 'done', stopReason: 'stop' } } as const;
        return;
      }
      const promptText = JSON.stringify(req.messages);
      const toolMsgs = req.messages.filter((m) => m.role === 'tool');
      if (toolMsgs.length === 0) {
        const tag = promptText.includes('CASE-ALLOW')
          ? 'ALLOW'
          : promptText.includes('CASE-DENY')
            ? 'DENY'
            : promptText.includes('CASE-STOP')
              ? 'STOP'
              : 'RACE';
        yield {
          candidate,
          event: {
            type: 'tool-call',
            call: { id: `tc-${tag}`, name: 'WriteNote', arguments: { title: tag, content: tag } },
          },
        } as const;
        yield { candidate, event: { type: 'done', stopReason: 'tool_calls' } } as const;
        return;
      }
      yield { candidate, event: { type: 'text', delta: `FINISHED:${String(toolMsgs[0]!.content)}` } } as const;
      yield { candidate, event: { type: 'done', stopReason: 'stop' } } as const;
    });

    // A) Normal approve before deadline -> executes once, finishes done, notifies once; passing original deadline has no effect.
    const wAllow = (server.kernel as any).executeSubagentLoop({
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId,
      prompt: 'CASE-ALLOW',
      subagentType: 'generalPurpose',
      background: true,
      bubbleApprovals: true,
      notifyOnComplete: true,
      timeoutMs: 10_000,
    });
    await advanceUntil(() => pendingApprovals(server, 'main').length === 1);
    const allowCard = String(pendingApprovals(server, 'main')[0]!.entry_id);
    await vi.advanceTimersByTimeAsync(2_000);
    await server.kernel.resolveApproval({ agentId: 'main', entryId: allowCard, decision: 'allow-once' });
    const allowRes = await wAllow.promise;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(allowRes.ok).toBe(true);
    expect(executedTools).toEqual(['ALLOW']);
    expect(approvalRow(server, 'main', allowCard)?.status).toBe('approved');
    expect(hiddenTurns).toHaveLength(1);

    // B) Normal deny before deadline -> does not execute, finishes done, notifies once.
    const wDeny = (server.kernel as any).executeSubagentLoop({
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId,
      prompt: 'CASE-DENY',
      subagentType: 'generalPurpose',
      background: true,
      bubbleApprovals: true,
      notifyOnComplete: true,
      timeoutMs: 10_000,
    });
    await advanceUntil(() => pendingApprovals(server, 'main').length === 1);
    const denyCard = String(pendingApprovals(server, 'main')[0]!.entry_id);
    await server.kernel.resolveApproval({ agentId: 'main', entryId: denyCard, decision: 'deny' });
    const denyRes = await wDeny.promise;
    expect(denyRes.ok).toBe(true);
    expect(denyRes.result).toContain('"denied":true');
    expect(executedTools).toEqual(['ALLOW']);
    expect(approvalRow(server, 'main', denyCard)?.status).toBe('denied');
    expect(hiddenTurns).toHaveLength(2);

    // C) Stop while waiting -> card expired, slot freed, zero tool execution, zero wakeup, late approve is no-op.
    const wStop = (server.kernel as any).executeSubagentLoop({
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId,
      prompt: 'CASE-STOP',
      subagentType: 'generalPurpose',
      background: true,
      bubbleApprovals: true,
      notifyOnComplete: true,
      timeoutMs: 10_000,
    });
    await advanceUntil(() => pendingApprovals(server, 'main').length === 1);
    const stopCard = String(pendingApprovals(server, 'main')[0]!.entry_id);
    expect(server.kernel.cancelWorker({ parentAgentId: 'main', conversationAgentId: 'main', subagentId: wStop.record.id }).ok).toBe(true);
    const stopRes = await wStop.promise;
    await server.kernel.resolveApproval({ agentId: 'main', entryId: stopCard, decision: 'allow-once' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(stopRes.ok).toBe(false);
    expect(approvalRow(server, 'main', stopCard)?.status).toBe('expired');
    expect(executedTools).toEqual(['ALLOW']);
    expect(hiddenTurns).toHaveLength(2);

    // D) Race: deadline expires at exact boundary right before/with concurrent resolveApproval('allow-once') and cancelWorker.
    const wRace = (server.kernel as any).executeSubagentLoop({
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId,
      prompt: 'CASE-RACE',
      subagentType: 'generalPurpose',
      background: true,
      bubbleApprovals: true,
      timeoutMs: 10_000,
    });
    await advanceUntil(() => pendingApprovals(server, 'main').length === 1);
    const raceCard = String(pendingApprovals(server, 'main')[0]!.entry_id);
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.all([
      server.kernel.resolveApproval({ agentId: 'main', entryId: raceCard, decision: 'allow-once' }),
      Promise.resolve(server.kernel.cancelWorker({ parentAgentId: 'main', conversationAgentId: 'main', subagentId: wRace.record.id })),
    ]);
    const raceRes = await wRace.promise;
    await vi.advanceTimersByTimeAsync(0);
    expect(raceRes.ok).toBe(false);
    expect(raceRes.error).toContain('wall-clock timeout');
    expect(approvalRow(server, 'main', raceCard)?.status).toBe('expired');
    expect(executedTools).toEqual(['ALLOW']);
    // Only one failure wakeup for wRace (total 3 across ALLOW + DENY + RACE).
    expect(hiddenTurns).toHaveLength(3);
    expect(server.kernel.approvals.pendingSubagentApprovals.size).toBe(0);
    expect(server.kernel.subagents.listRunningSubagents('main')).toHaveLength(0);
    expect(server.db.getAgentRecord('main')!.awaitingUserResponse).toBeNull();
  });

  it('5. fails cleanly without emitting an approval card if deadline expires during auto-review or on final maxSteps', async () => {
    vi.useFakeTimers();
    const t0 = 1_700_000_400_000;
    vi.setSystemTime(t0);

    const { server, userId, candidate } = setupIsolatedHost();
    // Set box_exec to allow so classifyAutoReviewAction is invoked.
    server.connectors.setBotToolPermissions('main', {
      defaultLevel: 'allow',
      tools: { box_exec: 'allow' },
      connectors: {},
    });
    vi.spyOn(autoReview, 'classifyAutoReviewAction').mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 12_000));
      return { decision: 'ask', source: 'llm', reason: 'Late review' };
    });
    const hiddenTurns: string[] = [];
    vi.spyOn(server.kernel as any, 'runHiddenTurn').mockImplementation(async (_a: string, _u: string, prompt: string) => {
      hiddenTurns.push(prompt);
    });
    let workerLlmCalls = 0;
    vi.spyOn(server.router, 'streamWithFallback').mockImplementation(async function* (_agentId, req) {
      if (req.metadata?.subagentId) workerLlmCalls += 1;
      yield {
        candidate,
        event: {
          type: 'tool-call',
          call: { id: 'tc-exec', name: 'box_exec', arguments: { command: 'ls' } },
        },
      } as const;
      yield { candidate, event: { type: 'done', stopReason: 'tool_calls' } } as const;
    });

    const handle = (server.kernel as any).executeSubagentLoop({
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId,
      prompt: 'Deadline during review on maxSteps=1',
      subagentType: 'generalPurpose',
      background: true,
      bubbleApprovals: true,
      maxSteps: 1,
      timeoutMs: 10_000,
    });

    await vi.advanceTimersByTimeAsync(12_000);
    const outcome = await handle.promise;
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain('wall-clock timeout');
    expect(workerLlmCalls).toBe(1); // Never entered maxSteps wrap-up LLM call.
    expect(hiddenTurns).toHaveLength(1);
    expect(pendingApprovals(server, 'main')).toHaveLength(0);
    expect(server.kernel.approvals.pendingSubagentApprovals.size).toBe(0);
    expect(server.kernel.subagents.listRunningSubagents('main')).toHaveLength(0);
  });
});
