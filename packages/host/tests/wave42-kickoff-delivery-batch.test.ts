import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RepeatToolReminderTracker,
  TurnStateHandle,
  TurnVerificationTracker,
} from '../src/kernel/engine/index.js';
import type { ChatMessage, ToolCall } from '../src/kernel/providers/types.js';
import { ToolResultPublisher } from '../src/kernel/tool-results.js';
import type { ToolExecutionResult } from '../src/kernel/tools.js';
import { detectRecentSilentToolContagion, TurnDelivery } from '../src/kernel/turn-delivery.js';
import { createInFlightKickoffGuard } from '../src/kernel/turn-kickoff.js';
import { TurnLifecycle } from '../src/kernel/turn-lifecycle.js';
import { createReplyBuffer } from '../src/kernel/turn-reply-buffer.js';
import { shouldRunSemanticLoopCheck } from '../src/kernel/turn-steps.js';
import { createTurnToolBatch, patchAgentActiveProgress } from '../src/kernel/turn-tool-batch.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const tmpDirs: string[] = [];
const servers: HostServer[] = [];

function makeTempDir(prefix = 'rokbot-w42-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeToolCall(name: string, id = `tc-${name}`, args: Record<string, unknown> = {}): ToolCall {
  return { id, name, arguments: args };
}

async function bootTestServer() {
  const dir = makeTempDir();
  const wsDir = path.join(dir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'a.ts'), 'export const a = 1;\n');
  const server = createHostServer({
    dataDir: dir,
    host: '127.0.0.1',
    port: 0,
    forceDemoLlm: true,
    boxMode: 'host',
    hostBoxWorkspaceDir: wsDir,
  });
  servers.push(server);
  await server.start(false);
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  server.db.setHostSettings(admin.id, 'admin', { localToolPermission: 'always' });
  return { server, dir, wsDir, userId: admin.id };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (servers.length > 0) {
    try {
      await servers.pop()!.stop();
    } catch {
      // ignore
    }
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Wave 42B: pre-tool flush, kickoff accumulation, reaction delivery, repeat dedupe, interrupt sync & activeProgress', () => {
  it('1. flushPreTool flushes buffered short acks under streamingRepliesEnabled=true while keeping silent sentinels suppressed', async () => {
    const { server } = await bootTestServer();
    const conv = server.db.getAgentRecord('main')!;

    // (a) Short ack held back by leading whitespace under streamingRepliesEnabled=true
    const deliveryA = new TurnDelivery(server.kernel.turns, conv.id, false);
    const replyA = createReplyBuffer(
      { db: server.db, bus: server.bus },
      {
        conversation: conv,
        speaker: conv,
        userId: conv.ownerUserId,
        requestId: 'req-w42-flush-live',
        isGroup: false,
        streamingRepliesEnabled: true,
        isSilenceAllowedTurn: false,
        delivery: deliveryA,
        verifyingReply: false,
      },
      new AbortController().signal,
      () => {},
    );

    replyA.append('\n我先查一下');
    expect(replyA.draft.entryId).toBeNull();
    expect(deliveryA.visible).toBe(false);

    replyA.flushPreTool();
    expect(replyA.draft.entryId).toBeTruthy();
    expect(deliveryA.visible).toBe(true);
    const flushedEntry = server.db.getTranscriptEntry(conv.id, replyA.draft.entryId!) as
      | { streaming?: boolean; message?: { content?: string } }
      | undefined;
    expect(flushedEntry?.streaming).toBe(false);
    expect(flushedEntry?.message?.content).toBe('我先查一下');

    // (b) Short post-SendToUser ack held back by afterSend must remain suppressed
    const deliveryB = new TurnDelivery(server.kernel.turns, conv.id, false);
    deliveryB.recordToolResult(makeToolCall('SendToUser', 's1', { content: 'First message' }), {
      output: { ok: true },
      isError: false,
    });
    const replyB = createReplyBuffer(
      { db: server.db, bus: server.bus },
      {
        conversation: conv,
        speaker: conv,
        userId: conv.ownerUserId,
        requestId: 'req-w42-flush-sentinel',
        isGroup: false,
        streamingRepliesEnabled: true,
        isSilenceAllowedTurn: false,
        delivery: deliveryB,
        verifyingReply: false,
      },
      new AbortController().signal,
      () => {},
    );
    // Simulate subsequent tool work so suppressLive is false while toolDeliveries > 0
    deliveryB.workAfterDelivery = true;
    replyB.append('好的');
    expect(replyB.draft.entryId).toBeNull();
    replyB.flushPreTool();
    expect(replyB.draft.entryId).toBeNull();

    // (c) Non-sentinel short phrase after workAfterDelivery flushes cleanly under streamingRepliesEnabled=true
    const replyC = createReplyBuffer(
      { db: server.db, bus: server.bus },
      {
        conversation: conv,
        speaker: conv,
        userId: conv.ownerUserId,
        requestId: 'req-w42-flush-nonsentinel',
        isGroup: false,
        streamingRepliesEnabled: true,
        isSilenceAllowedTurn: false,
        delivery: deliveryB,
        verifyingReply: false,
      },
      new AbortController().signal,
      () => {},
    );
    replyC.append('继续排查日志');
    expect(replyC.draft.entryId).toBeNull();
    replyC.flushPreTool();
    expect(replyC.draft.entryId).toBeTruthy();
    const entryC = server.db.getTranscriptEntry(conv.id, replyC.draft.entryId!) as
      | { message?: { content?: string } }
      | undefined;
    expect(entryC?.message?.content).toBe('继续排查日志');
  });

  it('2a. kickoffGuard accumulates silent wait across consecutive fast tool batches instead of resetting to 250ms', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T12:00:00.000Z'));
    vi.stubEnv('ROKBOT_PRE_TOOL_KICKOFF_GRACE_MS', '250');

    const { server } = await bootTestServer();
    const conv = server.db.getAgentRecord('main')!;
    const delivery = new TurnDelivery(server.kernel.turns, conv.id, false);
    const guard = createInFlightKickoffGuard(
      { db: server.db, bus: server.bus },
      {
        convId: conv.id,
        ownerUserId: conv.ownerUserId,
        requestId: 'req-w42-kickoff-accum',
        delivery,
        isGroup: false,
        isHiddenTurn: false,
        isDemoLlmMode: () => false,
        getTargetUserPrompt: () => 'Check files and logs',
      },
    );

    // Step 0 fast tool batch (150ms < 250ms) cancels without emitting
    guard.armForToolBatch([makeToolCall('box_read_files', 'tc-0', { paths: ['a.ts'] })], 0);
    vi.advanceTimersByTime(150);
    guard.cancel();
    expect(delivery.inFlightKickoffSent).toBe(false);

    // Step 1 starts immediately: only 100ms remaining out of 250ms grace (not another 250ms!)
    guard.armForToolBatch([makeToolCall('box_grep', 'tc-1', { pattern: 'foo' })], 1);
    vi.advanceTimersByTime(99);
    expect(delivery.inFlightKickoffSent).toBe(false);
    vi.advanceTimersByTime(1);
    expect(delivery.inFlightKickoffSent).toBe(true);
    guard.dispose();

    // Case (b): upstream streaming waited 3s between step 0 and step 1 -> step 1 emits immediately
    const delivery2 = new TurnDelivery(server.kernel.turns, conv.id, false);
    const guard2 = createInFlightKickoffGuard(
      { db: server.db, bus: server.bus },
      {
        convId: conv.id,
        ownerUserId: conv.ownerUserId,
        requestId: 'req-w42-kickoff-upstream',
        delivery: delivery2,
        isGroup: false,
        isHiddenTurn: false,
        isDemoLlmMode: () => false,
        getTargetUserPrompt: () => 'Inspect repo',
      },
    );
    guard2.armForToolBatch([makeToolCall('box_read_files', 'tc-a', { paths: ['a.ts'] })], 0);
    vi.advanceTimersByTime(20);
    guard2.cancel();
    expect(delivery2.inFlightKickoffSent).toBe(false);

    // Simulate 3s upstream LLM streaming before step 1 fast tool batch
    vi.advanceTimersByTime(3_000);
    guard2.armForToolBatch([makeToolCall('box_grep', 'tc-b', { pattern: 'bar' })], 1);
    expect(delivery2.inFlightKickoffSent).toBe(true);
    guard2.dispose();
  });

  it('2b. TurnDelivery.remindProgress and detectRecentSilentToolContagion reinforce after silent tool steps', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T12:05:00.000Z'));

    const td = new TurnDelivery({} as never, 'main', false);
    const nudges: ChatMessage[] = [];
    const ts = new TurnStateHandle({ maxSteps: 20 });
    ts.stepIndex = 0;

    // Step 0 fast box_read_files at t=0 -> 0 nudges; at >=1500ms -> nudges immediately
    td.remindProgress([makeToolCall('box_read_files')], ts, undefined, () => false, (m) => nudges.push(m), 'Check');
    expect(nudges).toHaveLength(0);

    vi.advanceTimersByTime(1_600);
    td.remindProgress([makeToolCall('box_read_files')], ts, undefined, () => false, (m) => nudges.push(m), 'Check');
    expect(nudges).toHaveLength(1);

    // Level-1 escalation triggers at 5s wall-clock instead of waiting 10s
    vi.advanceTimersByTime(5_100);
    ts.stepIndex = 1;
    td.remindProgress([makeToolCall('box_grep')], ts, undefined, () => false, (m) => nudges.push(m), 'Check');
    expect(nudges).toHaveLength(2);
    expect(String(nudges[1]!.content)).toContain('Multiple steps have run');

    // With synthetic kickoff already visible, Step 0/1 avoid immediate double-nudging; Step >= 2 nudges cleanly
    const tdKick = new TurnDelivery({} as never, 'main', false);
    tdKick.recordInFlightKickoff();
    const kickNudges: ChatMessage[] = [];
    ts.stepIndex = 0;
    tdKick.remindProgress([makeToolCall('box_exec')], ts, undefined, () => false, (m) => kickNudges.push(m), 'Check');
    expect(kickNudges).toHaveLength(0);
    ts.stepIndex = 2;
    tdKick.remindProgress([makeToolCall('box_exec')], ts, undefined, () => false, (m) => kickNudges.push(m), 'Check');
    expect(kickNudges).toHaveLength(1);

    // detectRecentSilentToolContagion catches multi-step silent prior turn (2+ silent tool steps)
    const multiStepSilentMsgs: ChatMessage[] = [
      { role: 'user', content: 'Find bug' },
      { role: 'assistant', content: '', toolCalls: [makeToolCall('box_read_files', 'r1')] },
      { role: 'tool', toolCallId: 'r1', name: 'box_read_files', content: '{}', isError: false },
      { role: 'assistant', content: '', toolCalls: [makeToolCall('box_grep', 'g1')] },
      { role: 'tool', toolCallId: 'g1', name: 'box_grep', content: '{}', isError: false },
      { role: 'assistant', content: 'Found it.' },
      { role: 'user', content: 'Now check next file' },
    ];
    expect(detectRecentSilentToolContagion(multiStepSilentMsgs, { estimatedTokens: 10_000 })).toEqual({
      shouldReinforce: true,
      reason: 'silent_streak',
    });
  });

  it('3. ReactToMessage does not increment delivery.toolDeliveries, mark visible, suppress short confirmations, or disable remindProgress', async () => {
    const { server } = await bootTestServer();
    const conv = server.db.getAgentRecord('main')!;
    const delivery = new TurnDelivery(server.kernel.turns, conv.id, false);

    for (const name of ['ReactToMessage', 'react_to_message', 'add_reaction']) {
      delivery.recordToolResult(makeToolCall(name, `tc-${name}`, { emoji: '👍' }), {
        output: { ok: true },
        isError: false,
      });
    }
    expect(delivery.toolDeliveries).toBe(0);
    expect(delivery.visible).toBe(false);
    expect(delivery.hasSubstantiveReply).toBe(false);

    // Short follow-up confirmation "好的" must NOT be suppressed as afterSend=true
    const reply = createReplyBuffer(
      { db: server.db, bus: server.bus },
      {
        conversation: conv,
        speaker: conv,
        userId: conv.ownerUserId,
        requestId: 'req-w42-react-followup',
        isGroup: false,
        streamingRepliesEnabled: false,
        isSilenceAllowedTurn: false,
        delivery,
        verifyingReply: false,
      },
      new AbortController().signal,
      () => {},
    );
    reply.append('好的');
    reply.flushPreTool();
    expect(reply.draft.entryId).toBeTruthy();
    expect(delivery.visible).toBe(true);

    // If no text followed ReactToMessage, remindProgress still fires normally
    const deliverySilent = new TurnDelivery(server.kernel.turns, conv.id, false);
    deliverySilent.recordToolResult(makeToolCall('ReactToMessage', 'tc-r', { emoji: '👀' }), {
      output: { ok: true },
      isError: false,
    });
    const nudges: ChatMessage[] = [];
    const ts = new TurnStateHandle({ maxSteps: 20 });
    ts.stepIndex = 1;
    deliverySilent.remindProgress([makeToolCall('box_read_files')], ts, undefined, () => false, (m) => nudges.push(m), '查一下');
    expect(nudges).toHaveLength(1);
  });

  it('4a. RepeatToolReminderTracker nudges read-only duplicates at count=2 while keeping 3/5/8 escalation intact', () => {
    const tracker = new RepeatToolReminderTracker();
    const r1 = tracker.observe('box_read_file', { path: 'a.ts' });
    expect(r1.reminder).toBeNull();
    expect(r1.shouldBreak).toBe(false);

    const r2 = tracker.observe('box_read_file', { path: 'a.ts' });
    expect(r2.reminder).toContain('2 times');
    expect(r2.shouldBreak).toBe(false);

    const r3 = tracker.observe('box_read_file', { path: 'a.ts' });
    expect(r3.reminder).toContain('3 times');
    expect(r3.shouldBreak).toBe(false);

    const r4 = tracker.observe('box_read_file', { path: 'a.ts' });
    expect(r4.reminder).toBeNull();

    const r5 = tracker.observe('box_read_file', { path: 'a.ts' });
    expect(r5.reminder).toContain('5 times');

    // Non-read-only or WebSearch without opt.readOnly keeps count=2 null
    expect(tracker.observe('WebSearch', { query: 'q' }).reminder).toBeNull();
    expect(tracker.observe('WebSearch', { query: 'q' }).reminder).toBeNull();
  });

  it('4b. interrupt(true) preserves already-committed DB tool results in messages instead of pushing fake interrupted receipts', async () => {
    const { server, userId } = await bootTestServer();
    const conv = server.db.getAgentRecord('main')!;
    server.db.updateAgentFields(conv.id, { isRunning: true });

    const stepAbort = new AbortController();
    const toolCalls: ToolCall[] = [
      makeToolCall('box_read_file', 'tc-committed', { path: 'a.ts' }),
      makeToolCall('box_read_file', 'tc-unsettled', { path: 'b.ts' }),
    ];
    const messages: ChatMessage[] = [
      { role: 'user', content: 'Read two files' },
      { role: 'assistant', content: '', toolCalls },
    ];
    const delivery = new TurnDelivery(server.kernel.turns, conv.id, false);
    const turns = new TurnLifecycle();

    await turns.enqueue(
      conv.id,
      async (turn) => {
        const batch = createTurnToolBatch(
          {
            db: server.db,
            bus: server.bus,
            router: server.router,
            boxManager: server.boxManager,
            connectors: server.connectors,
            approvals: { emitApprovalRequest: vi.fn() } as never,
            pendingBatches: { park: vi.fn() } as never,
            autoReviewCache: new Map(),
            toolJournal: server.kernel.toolJournal,
            turnSteer: server.kernel.turnSteer,
            history: server.kernel.history,
            pendingWorkLedger: { updateTurnProgress: () => {} } as never,
            results: new ToolResultPublisher({ db: server.db, bus: server.bus, boxManager: server.boxManager }),
            publishToolArtifacts: async (_cid, _uid, _rid, execRes) => {
              // Simulate a user steer/pivot aborting the step right after DB committed tc-committed!
              if ((execRes.output as { marker?: string })?.marker === 'first') {
                stepAbort.abort(new DOMException('User pivoted', 'AbortError'));
              }
            },
            collectVisionFrames: () => [],
            toolSpills: server.kernel.toolSpills,
            workingState: { observeToolOutcome: () => {} } as never,
            summaries: {} as never,
          },
          {
            conversation: conv,
            speaker: conv,
            userId,
            requestId: 'req-w42-interrupt-sync',
            isGroup: false,
            turn,
            stepSignal: stepAbort.signal,
            turnState: new TurnStateHandle({ maxSteps: 8 }),
            steerHandle: null,
            turnTaskIntent: 'Read two files',
            toolCallCount: 2,
            messages,
            toolCalls,
            stepTools: {
              isReadOnly: () => true,
              checkAutoReview: () => ({ required: false, blocked: false, approvalType: '', actionSignature: '' }),
              read: async (tc: ToolCall): Promise<ToolExecutionResult> => {
                if (tc.id === 'tc-committed') {
                  return { output: { ok: true, marker: 'first', data: 'real-content' }, isError: false };
                }
                await new Promise((r) => setTimeout(r, 80));
                return { output: { ok: true, data: 'late-second' }, isError: false };
              },
              executeApproved: async () => ({ output: { ok: true }, isError: false }),
              discardAll: () => {},
            } as never,
            timeoutSuspension: { suspend: () => () => {} } as never,
            delivery,
            verificationTracker: new TurnVerificationTracker(),
          },
        );

        try {
          await batch.run();
          batch.assertStepLive();
        } catch {
          batch.interrupt(true);
        } finally {
          batch.dispose();
        }
      },
      () => {},
    );

    const toolMsgs = messages.filter((m): m is Extract<ChatMessage, { role: 'tool' }> => m.role === 'tool');
    expect(toolMsgs).toHaveLength(2);
    expect(toolMsgs[0]!.toolCallId).toBe('tc-committed');
    expect(toolMsgs[0]!.isError).toBe(false);
    expect(String(toolMsgs[0]!.content)).toContain('real-content');
    expect(String(toolMsgs[0]!.content)).not.toContain('interrupted');

    expect(toolMsgs[1]!.toolCallId).toBe('tc-unsettled');
    expect(toolMsgs[1]!.isError).toBe(true);
    expect(String(toolMsgs[1]!.content)).toContain('interrupted');

    // Transcript DB and in-memory messages agree on tc-committed
    const trRows = server.db
      .getTranscriptTail(conv.id, undefined, 20)
      .entries.filter((e) => e.kind === 'tool-result') as Array<{ toolCallId: string; isError?: boolean }>;
    const committedRow = trRows.find((r) => r.toolCallId === 'tc-committed');
    expect(committedRow?.isError).toBe(false);
  });

  it('5. createTurnToolBatch preserves needs_you currentStep and monotonic liveStep via patchAgentActiveProgress, and shouldRunSemanticLoopCheck skips high_step_fallback on mutating/verification success', async () => {
    const { server, userId } = await bootTestServer();
    const conv = server.db.getAgentRecord('main')!;
    server.db.updateAgentFields(conv.id, {
      isRunning: true,
      activeProgress: {
        kind: 'needs_you',
        phase: 'blocked',
        currentStep: '待确认操作（1）',
        pendingApprovals: 1,
        retryStep: { retryTag: 'r1', detail: '重试中' },
        liveStep: { stepIndex: 1, toolName: 'box_exec', startedAtMs: Date.now() + 10_000 },
      },
    });

    // Running a batch with an older startedAtMs must not clobber newer liveStep, needs_you currentStep, or retryStep
    const turns = new TurnLifecycle();
    await turns.enqueue(
      conv.id,
      async (turn) => {
        const batch = createTurnToolBatch(
          {
            db: server.db,
            bus: server.bus,
            router: server.router,
            boxManager: server.boxManager,
            connectors: server.connectors,
            approvals: { emitApprovalRequest: vi.fn() } as never,
            pendingBatches: { park: vi.fn() } as never,
            autoReviewCache: new Map(),
            toolJournal: server.kernel.toolJournal,
            turnSteer: server.kernel.turnSteer,
            history: server.kernel.history,
            pendingWorkLedger: { updateTurnProgress: () => {} } as never,
            results: new ToolResultPublisher({ db: server.db, bus: server.bus, boxManager: server.boxManager }),
            publishToolArtifacts: async () => {},
            collectVisionFrames: () => [],
            toolSpills: server.kernel.toolSpills,
            workingState: { observeToolOutcome: () => {} } as never,
            summaries: {} as never,
          },
          {
            conversation: conv,
            speaker: conv,
            userId,
            requestId: 'req-w42-ap-monotonic',
            isGroup: false,
            turn,
            stepSignal: new AbortController().signal,
            turnState: new TurnStateHandle({ maxSteps: 8 }),
            steerHandle: null,
            turnTaskIntent: 'Read a.ts',
            toolCallCount: 1,
            messages: [{ role: 'user', content: 'Read a.ts' }],
            toolCalls: [makeToolCall('box_read_file', 'tc-ap-1', { path: 'a.ts' })],
            stepTools: {
              isReadOnly: () => true,
              checkAutoReview: () => ({ required: false, blocked: false, approvalType: '', actionSignature: '' }),
              read: async () => ({ output: { ok: true }, isError: false }),
              executeApproved: async () => ({ output: { ok: true }, isError: false }),
              discardAll: () => {},
            } as never,
            timeoutSuspension: { suspend: () => () => {} } as never,
            delivery: new TurnDelivery(turns, conv.id, false),
            verificationTracker: new TurnVerificationTracker(),
          },
        );
        try {
          await batch.run();
        } finally {
          batch.dispose();
        }
      },
      () => {},
    );

    const apAfterStale = server.db.getAgentRecord(conv.id)?.activeProgress as Record<string, unknown>;
    expect(apAfterStale.currentStep).toBe('待确认操作（1）');
    expect((apAfterStale.liveStep as { toolName?: string })?.toolName).toBe('box_exec');
    expect((apAfterStale.retryStep as { retryTag?: string })?.retryTag).toBe('r1');

    // Direct patchAgentActiveProgress preserves needs_you blocked state when patching liveStep
    const updatedAp = patchAgentActiveProgress(
      { db: server.db, bus: server.bus },
      {
        agentId: conv.id,
        ownerUserId: conv.ownerUserId,
        mutate: (_cur, curAp) => ({
          activeProgress: { ...(curAp ?? {}), customMarker: 'kept' },
        }),
      },
    );
    expect((updatedAp?.updated?.activeProgress as Record<string, unknown>)?.customMarker).toBe('kept');
    expect((updatedAp?.updated?.activeProgress as Record<string, unknown>)?.currentStep).toBe('待确认操作（1）');

    // shouldRunSemanticLoopCheck fast-path skips high_step_fallback when step 12 just succeeded on write or verification command
    const mutatingMessages: ChatMessage[] = [
      { role: 'user', content: 'Edit and test' },
      { role: 'assistant', content: '', toolCalls: [makeToolCall('box_read_file', 'r1', { path: 'a.ts' })] },
      { role: 'tool', toolCallId: 'r1', name: 'box_read_file', content: 'a', isError: false },
      { role: 'assistant', content: '', toolCalls: [makeToolCall('box_read_file', 'r2', { path: 'b.ts' })] },
      { role: 'tool', toolCallId: 'r2', name: 'box_read_file', content: 'b', isError: false },
      { role: 'assistant', content: '', toolCalls: [makeToolCall('box_write_file', 'w1', { path: 'c.ts', content: 'c' })] },
      { role: 'tool', toolCallId: 'w1', name: 'box_write_file', content: '{"ok":true}', isError: false },
    ];
    expect(shouldRunSemanticLoopCheck({ messages: mutatingMessages, stepIndex: 12 })).toEqual({ run: false });

    const verifyMessages: ChatMessage[] = [
      { role: 'user', content: 'Test project' },
      { role: 'assistant', content: '', toolCalls: [makeToolCall('box_read_file', 'vr1', { path: 'a.ts' })] },
      { role: 'tool', toolCallId: 'vr1', name: 'box_read_file', content: 'a', isError: false },
      { role: 'assistant', content: '', toolCalls: [makeToolCall('box_read_file', 'vr2', { path: 'b.ts' })] },
      { role: 'tool', toolCallId: 'vr2', name: 'box_read_file', content: 'b', isError: false },
      { role: 'assistant', content: '', toolCalls: [makeToolCall('box_exec', 've1', { command: 'pnpm test' })] },
      { role: 'tool', toolCallId: 've1', name: 'box_exec', content: '{"exitCode":0,"stdout":"pass"}', isError: false },
    ];
    expect(shouldRunSemanticLoopCheck({ messages: verifyMessages, stepIndex: 12 })).toEqual({ run: false });
  });
});
