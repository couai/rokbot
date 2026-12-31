import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { AutoCompactionController, compactMessagesInPlaceForOverflow } from '../src/kernel/compaction.js';
import { PlanModeManager, SummarizationOrchestrator, TurnSteerController } from '../src/kernel/engine/index.js';
import { dispatchPrompt } from '../src/kernel/prompt-dispatch.js';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { PENDING_WORK_SCOPE, PendingWorkLedger, type PendingWorkEntry } from '../src/kernel/turn-continuity.js';
import { TurnLifecycle } from '../src/kernel/turn-lifecycle.js';
import { HostDatabase } from '../src/storage/db.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function makeTempDb(agentIds: string[] = ['ag-1']): { db: HostDatabase; bus: EventBus } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w13-'));
  const db = new HostDatabase(dir);
  const now = Date.now();
  db.db
    .prepare(
      "INSERT INTO users (id, username, display_name, password_hash, role, created_at_ms, updated_at_ms) VALUES ('u1', 'u1', 'User 1', 'hash', 'admin', ?, ?)",
    )
    .run(now, now);
  for (const agentId of agentIds) {
    db.db
      .prepare(
        "INSERT INTO agents (id, name, owner_user_id, is_group, created_at_ms, updated_at_ms) VALUES (?, ?, 'u1', 0, ?, ?)",
      )
      .run(agentId, agentId, now, now);
  }
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { db, bus: new EventBus(db) };
}

function appendChat(db: HostDatabase, agentId: string, count: number): void {
  for (let i = 1; i <= count; i++) {
    db.appendTranscriptEntry(agentId, {
      kind: 'message',
      id: `${agentId}-m-${i}`,
      role: i % 2 === 1 ? 'user' : 'assistant',
      content: `turn ${i} payload`,
      timestampMs: 1_700_000_000_000 + i * 1000,
    });
  }
}

describe('compaction, prompt-dispatch shutdown, and plan-mode gating', () => {
  it('coalesces concurrent compactIfNeededAsync calls per agentId and cleans up after completion or failure', async () => {
    const { db, bus } = makeTempDb(['ag-1', 'ag-2']);
    appendChat(db, 'ag-1', 24);
    appendChat(db, 'ag-2', 24);

    const events: string[] = [];
    vi.spyOn(bus, 'publish').mockImplementation((channel, payload) => {
      const p = payload as { type?: string; agentId?: string };
      if (channel === 'transcript' && p.type === 'compacted' && p.agentId) {
        events.push(p.agentId);
      }
      return {
        id: 'ev-1',
        seq: 1,
        channel,
        payload,
        createdAtMs: Date.now(),
      };
    });

    const summarizer = new SummarizationOrchestrator();
    const controller = new AutoCompactionController(db, bus, summarizer);

    let releaseAg1!: () => void;
    const ag1Started = new Promise<void>((r) => {
      releaseAg1 = r;
    });
    let resolveAg1Summary!: (s: string) => void;
    const ag1Calls: string[] = [];
    const ag2Calls: string[] = [];

    const streamSummaryFn = vi.fn(async (p: { agentId: string }) => {
      if (p.agentId === 'ag-1') {
        ag1Calls.push(p.agentId);
        releaseAg1();
        return new Promise<string>((resolve) => {
          resolveAg1Summary = resolve;
        });
      }
      ag2Calls.push(p.agentId);
      return 'Summary for ag-2';
    });

    const p1 = controller.compactIfNeededAsync({
      agentId: 'ag-1',
      ownerUserId: 'u1',
      estimatedTokens: 150_000,
      summaryThresholdTokens: 96_000,
      useLlm: true,
      streamSummaryFn,
    });
    await ag1Started;

    // Concurrent call for the same agentId coalesces onto p1; another agentId proceeds independently.
    const p1Dup = controller.compactIfNeededAsync({
      agentId: 'ag-1',
      ownerUserId: 'u1',
      estimatedTokens: 155_000,
      summaryThresholdTokens: 96_000,
      useLlm: true,
      streamSummaryFn,
    });
    const p2 = controller.compactIfNeededAsync({
      agentId: 'ag-2',
      ownerUserId: 'u1',
      estimatedTokens: 150_000,
      summaryThresholdTokens: 96_000,
      useLlm: true,
      streamSummaryFn,
    });

    const res2 = await p2;
    expect(res2.compacted).toBe(true);
    expect(ag2Calls).toHaveLength(1);

    resolveAg1Summary('Summary for ag-1');
    const [res1a, res1b] = await Promise.all([p1, p1Dup]);
    expect(res1a).toEqual(res1b);
    expect(res1a.compacted).toBe(true);
    expect(ag1Calls).toHaveLength(1);

    const ag1Checkpoints = db
      .getTranscriptTail('ag-1', undefined, 100)
      .entries.filter((e) => e.kind === 'context-compaction');
    expect(ag1Checkpoints).toHaveLength(1);
    expect(events.filter((id) => id === 'ag-1')).toHaveLength(1);
    expect(events.filter((id) => id === 'ag-2')).toHaveLength(1);

    // Failed run must clear inFlightByAgent so a subsequent attempt can run cleanly.
    const { db: db2, bus: bus2 } = makeTempDb(['ag-err']);
    appendChat(db2, 'ag-err', 24);
    const errController = new AutoCompactionController(db2, bus2, {
      summarizeNow: vi
        .fn()
        .mockRejectedValueOnce(new Error('transient summary failure'))
        .mockResolvedValueOnce({ summary: 'Recovered summary', usedLlm: true, source: 'llm' }),
    } as unknown as SummarizationOrchestrator);

    await expect(
      errController.compactIfNeededAsync({
        agentId: 'ag-err',
        ownerUserId: 'u1',
        estimatedTokens: 150_000,
        summaryThresholdTokens: 96_000,
        useLlm: true,
      }),
    ).rejects.toThrow('transient summary failure');

    const retryRes = await errController.compactIfNeededAsync({
      agentId: 'ag-err',
      ownerUserId: 'u1',
      estimatedTokens: 150_000,
      summaryThresholdTokens: 96_000,
      useLlm: true,
    });
    expect(retryRes.compacted).toBe(true);
  });

  it('compactMessagesInPlaceForOverflow caps oversized tool batch on attempt 1 before discarding on attempt 2', async () => {
    const hugeOutput = `START_${'X'.repeat(25_000)}_END`;
    const msgs: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'tc-1', name: 'box_read_file', arguments: { path: 'a.ts' } },
          { id: 'tc-2', name: 'box_read_file', arguments: { path: 'b.ts' } },
        ],
      },
      { role: 'tool', toolCallId: 'tc-1', name: 'box_read_file', content: hugeOutput },
      { role: 'tool', toolCallId: 'tc-2', name: 'box_read_file', content: 'small ok' },
    ];
    const summarizer = new SummarizationOrchestrator();

    // Attempt 1 with backward === 0: truncates oversized tool content while keeping the active tool batch intact.
    const attempt1 = await compactMessagesInPlaceForOverflow({
      agentId: 'ag-ovf',
      messages: msgs,
      attempt: 1,
      summarizer,
      useLlm: false,
    });
    expect(attempt1).not.toBeNull();
    expect(attempt1!.retainedTail).toBeUndefined();
    expect(attempt1!.compactedCount).toBe(1);
    expect(attempt1!.messages).toHaveLength(4);
    expect(attempt1!.messages[0]!.role).toBe('system');
    expect(attempt1!.messages[1]!.role).toBe('assistant');
    expect(attempt1!.messages[1]!.toolCalls).toHaveLength(2);
    expect(attempt1!.messages[2]!.role).toBe('tool');
    expect(attempt1!.messages[2]!.content).toContain('truncated mid-turn');
    expect(attempt1!.messages[2]!.content).toContain('START_');
    expect(attempt1!.messages[2]!.content).toContain('_END');
    expect(attempt1!.messages[2]!.content.length).toBeLessThan(hugeOutput.length);
    expect(attempt1!.messages[3]!.content).toBe('small ok');

    // Attempt 2 on the still-overflowing capped batch: discards/summarizes the batch.
    const attempt2 = await compactMessagesInPlaceForOverflow({
      agentId: 'ag-ovf',
      messages: attempt1!.messages,
      attempt: 2,
      summarizer,
      useLlm: false,
    });
    expect(attempt2).not.toBeNull();
    expect(attempt2!.retainedTail).toEqual([]);
    expect(attempt2!.messages).toHaveLength(2);
    expect(attempt2!.messages[0]!.role).toBe('system');
    expect(attempt2!.messages[1]!.role).toBe('user');
    expect(attempt2!.messages[1]!.content).toContain('[Conversation summary');

    // Attempt 1 when no tool batch message exceeds OVERFLOW_HARD_CAP_CHARS: immediately summarizes/discards.
    const smallBatch: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'tc-s', name: 'ping', arguments: {} }] },
      { role: 'tool', toolCallId: 'tc-s', name: 'ping', content: 'pong' },
    ];
    const smallAttempt1 = await compactMessagesInPlaceForOverflow({
      agentId: 'ag-ovf',
      messages: smallBatch,
      attempt: 1,
      summarizer,
      useLlm: false,
    });
    expect(smallAttempt1).not.toBeNull();
    expect(smallAttempt1!.retainedTail).toEqual([]);
    expect(smallAttempt1!.messages[1]!.content).toContain('[Conversation summary');
  });

  it('dispatchPrompt marks queued turn interrupted with host-stop-queued when shutting down', () => {
    const { db, bus } = makeTempDb(['ag-disp']);
    const ledger = new PendingWorkLedger(db, 'boot-disp-1', { mirrorPath: null });

    const executeTurn = vi.fn();
    const res = dispatchPrompt(
      {
        db,
        bus,
        pendingWorkLedger: ledger,
        turns: new TurnLifecycle(),
        turnSteer: new TurnSteerController(),
        onboardingInFlight: new Set<string>(),
        executeTurn,
        cancelOnboarding: vi.fn(),
        emitWebhookEvent: vi.fn(),
        onUserTurnAdmitted: () => {
          // Simulate host shutdown beginning after prompt admission commits but before enqueueAdmitted runs.
          ledger.shuttingDown = true;
        },
      },
      {
        agentId: 'ag-disp',
        userId: 'u1',
        clientNonce: 'nonce-stop-1',
        prompt: 'Please finish this after restart',
      },
    );

    expect(res).toMatchObject({ accepted: true });
    expect(executeTurn).not.toHaveBeenCalled();

    const saved = db.getJsonScope<{ pending: PendingWorkEntry[] }>(PENDING_WORK_SCOPE, { pending: [] });
    expect(saved.pending).toHaveLength(1);
    expect(saved.pending[0]!.interruptedReason).toBe('host-stop-queued');
    expect(typeof saved.pending[0]!.interruptedAtMs).toBe('number');
    expect(saved.pending[0]!.admitted).toBe(true);
  });

  it('PlanModeManager blocks non-file mutating and worker-spawning tools while gated and allows read-only tools', () => {
    const { db } = makeTempDb(['ag-plan']);
    const planMode = new PlanModeManager(db);

    const gatedTools = [
      'CreateAgent',
      'UpdateAgent',
      'CreateRoutine',
      'UpdateRoutine',
      'UpdateSkill',
      'canvas_create',
      'canvas_update',
      'DispatchWorkerTask',
      'box_write_file',
    ];
    const readOnlyTools = [
      'box_read_file',
      'box_read_files',
      'ListAgents',
      'canvas_read',
      'canvas_list',
      'CheckWorkerStatus',
      'ManagePlan',
    ];

    // Inactive -> nothing blocked
    for (const tool of gatedTools) {
      expect(planMode.isToolBlockedByPlanMode('ag-plan', tool), `${tool} when inactive`).toBe(false);
    }

    // Planning -> mutating & worker-spawning tools blocked, read-only tools allowed
    planMode.enter('ag-plan', { title: 'Test plan' });
    for (const tool of gatedTools) {
      expect(planMode.isToolBlockedByPlanMode('ag-plan', tool), `${tool} during planning`).toBe(true);
    }
    for (const tool of readOnlyTools) {
      expect(planMode.isToolBlockedByPlanMode('ag-plan', tool), `${tool} read-only during planning`).toBe(false);
    }

    // Awaiting approval -> still gated
    planMode.submit('ag-plan');
    for (const tool of gatedTools) {
      expect(planMode.isToolBlockedByPlanMode('ag-plan', tool), `${tool} awaiting approval`).toBe(true);
    }

    // Approved -> unblocked
    planMode.approve('ag-plan', 'LGTM');
    for (const tool of gatedTools) {
      expect(planMode.isToolBlockedByPlanMode('ag-plan', tool), `${tool} after approval`).toBe(false);
    }
  });
});
