import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TurnStateHandle,
  TurnVerificationTracker,
} from '../src/kernel/engine/index.js';
import type { ChatMessage, ToolCall } from '../src/kernel/providers/types.js';
import { ToolResultPublisher } from '../src/kernel/tool-results.js';
import type { ToolExecutionResult } from '../src/kernel/tools.js';
import { TurnDelivery } from '../src/kernel/turn-delivery.js';
import { TurnLifecycle } from '../src/kernel/turn-lifecycle.js';
import { shouldRunSemanticLoopCheck } from '../src/kernel/turn-steps.js';
import { createTurnToolBatch } from '../src/kernel/turn-tool-batch.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const tmpDirs: string[] = [];
const servers: HostServer[] = [];

function makeTempDir(prefix = 'kernel-w29-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function bootTestServer() {
  const dir = makeTempDir();
  const wsDir = path.join(dir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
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

function makeBatchDeps(server: HostServer) {
  return {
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
  };
}

afterEach(async () => {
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

describe('turn batch progress coalescing & semantic loop false-positive guard (w29)', () => {
  describe('1. turn-tool-batch activeProgress coalescing', () => {
    it('coalesces recomputeActiveProgress and updateAgentFields across a staggered 4-tool concurrent batch', async () => {
      const { server, userId } = await bootTestServer();
      const conv = server.db.getAgentRecord('main')!;
      server.db.updateAgentFields(conv.id, { isRunning: true });

      const updateAgentSpy = vi.spyOn(server.db, 'updateAgentFields');
      const recomputeSpy = vi.spyOn(server.db, 'recomputeActiveProgress');
      const busSpy = vi.spyOn(server.bus, 'publish');

      const toolCalls: ToolCall[] = Array.from({ length: 4 }, (_, i) => ({
        id: `stagger-${i}`,
        name: 'box_read_file',
        arguments: { path: `file-${i}.ts` },
      }));

      const turns = new TurnLifecycle();
      const execRes: ToolExecutionResult = { output: { ok: true }, isError: false };

      await turns.enqueue(
        conv.id,
        async (turn) => {
          const stepSignal = new AbortController().signal;
          const batch = createTurnToolBatch(makeBatchDeps(server), {
            conversation: conv,
            speaker: conv,
            userId,
            requestId: 'req-w29-stagger',
            isGroup: false,
            turn,
            stepSignal,
            turnState: new TurnStateHandle({ maxSteps: 8 }),
            steerHandle: null,
            turnTaskIntent: 'Read 4 files',
            toolCallCount: toolCalls.length,
            messages: [{ role: 'user', content: 'Read 4 files' }],
            toolCalls,
            stepTools: {
              isReadOnly: () => true,
              checkAutoReview: () => ({ required: false, blocked: false, approvalType: '', actionSignature: '' }),
              read: async (tc: ToolCall) => {
                const idx = Number(tc.id.split('-')[1] ?? 0);
                // Settle in separate macrotask ticks inside the 40ms coalesce window
                await new Promise((r) => setTimeout(r, 4 + idx * 4));
                return execRes;
              },
              executeApproved: async () => execRes,
              discardAll: () => {},
            } as never,
            timeoutSuspension: { suspend: () => () => {} } as never,
            delivery: new TurnDelivery(turns, conv.id, false),
            verificationTracker: new TurnVerificationTracker(),
          });

          updateAgentSpy.mockClear();
          recomputeSpy.mockClear();
          busSpy.mockClear();
          try {
            const res = await batch.run();
            expect(res.paused).toBe(false);
          } finally {
            batch.dispose();
          }

          const upsertEvents = busSpy.mock.calls.filter((c) => c[0] === 'agent-upserted');
          expect(recomputeSpy).toHaveBeenCalledTimes(1);
          expect(updateAgentSpy).toHaveBeenCalledTimes(3);
          expect(upsertEvents.length).toBe(2);
        },
        () => {},
      );

      expect(server.db.getAgentRecord(conv.id)?.activeProgress).toBeNull();
    });

    it('coalesces intermediate clearGroupCallEntries across a 4-tool sequential batch without dropping slow/single updates', async () => {
      const { server, userId } = await bootTestServer();
      const conv = server.db.getAgentRecord('main')!;
      server.db.updateAgentFields(conv.id, { isRunning: true });

      const updateAgentSpy = vi.spyOn(server.db, 'updateAgentFields');
      const recomputeSpy = vi.spyOn(server.db, 'recomputeActiveProgress');
      const busSpy = vi.spyOn(server.bus, 'publish');

      const seqCalls: ToolCall[] = Array.from({ length: 4 }, (_, i) => ({
        id: `seq-${i}`,
        name: 'box_exec',
        arguments: { command: `echo ${i}` },
      }));

      const turns = new TurnLifecycle();
      const execRes: ToolExecutionResult = { output: { exitCode: 0, stdout: 'ok' }, isError: false };

      await turns.enqueue(
        conv.id,
        async (turn) => {
          const stepSignal = new AbortController().signal;
          const batch = createTurnToolBatch(makeBatchDeps(server), {
            conversation: conv,
            speaker: conv,
            userId,
            requestId: 'req-w29-seq',
            isGroup: false,
            turn,
            stepSignal,
            turnState: new TurnStateHandle({ maxSteps: 8 }),
            steerHandle: null,
            turnTaskIntent: 'Run 4 commands',
            toolCallCount: seqCalls.length,
            messages: [{ role: 'user', content: 'Run 4 commands' }],
            toolCalls: seqCalls,
            stepTools: {
              isReadOnly: () => false,
              checkAutoReview: () => ({ required: false, blocked: false, approvalType: '', actionSignature: '' }),
              read: async () => execRes,
              executeApproved: async () => {
                await new Promise((r) => setTimeout(r, 50));
                return execRes;
              },
              discardAll: () => {},
            } as never,
            timeoutSuspension: { suspend: () => () => {} } as never,
            delivery: new TurnDelivery(turns, conv.id, false),
            verificationTracker: new TurnVerificationTracker(),
          });

          updateAgentSpy.mockClear();
          recomputeSpy.mockClear();
          busSpy.mockClear();
          try {
            const res = await batch.run();
            expect(res.paused).toBe(false);
          } finally {
            batch.dispose();
          }

          // Recompute only runs once at final settle instead of 4x between sequential calls
          expect(recomputeSpy).toHaveBeenCalledTimes(1);
          // 4 step progress updates + 1 final clear + 1 final recompute = 6 (instead of 4 * 3 = 12)
          expect(updateAgentSpy).toHaveBeenCalledTimes(6);
        },
        () => {},
      );

      // Single slow tool still emits leading liveStep and cleans up on settle
      const singleCall: ToolCall[] = [{ id: 'single-0', name: 'box_read_file', arguments: { path: 'slow.ts' } }];
      let seenLiveToolName: string | undefined;
      await turns.enqueue(
        conv.id,
        async (turn) => {
          const stepSignal = new AbortController().signal;
          const batch = createTurnToolBatch(makeBatchDeps(server), {
            conversation: conv,
            speaker: conv,
            userId,
            requestId: 'req-w29-single',
            isGroup: false,
            turn,
            stepSignal,
            turnState: new TurnStateHandle({ maxSteps: 8 }),
            steerHandle: null,
            turnTaskIntent: 'Read slow file',
            toolCallCount: 1,
            messages: [{ role: 'user', content: 'Read slow file' }],
            toolCalls: singleCall,
            stepTools: {
              isReadOnly: () => true,
              checkAutoReview: () => ({ required: false, blocked: false, approvalType: '', actionSignature: '' }),
              read: async () => {
                await new Promise((r) => setTimeout(r, 55));
                const rec = server.db.getAgentRecord(conv.id)?.activeProgress as {
                  liveStep?: { toolName?: string };
                } | null;
                seenLiveToolName = rec?.liveStep?.toolName;
                return execRes;
              },
              executeApproved: async () => execRes,
              discardAll: () => {},
            } as never,
            timeoutSuspension: { suspend: () => () => {} } as never,
            delivery: new TurnDelivery(turns, conv.id, false),
            verificationTracker: new TurnVerificationTracker(),
          });

          busSpy.mockClear();
          try {
            const res = await batch.run();
            expect(res.paused).toBe(false);
          } finally {
            batch.dispose();
          }
          const upsertEvents = busSpy.mock.calls.filter((c) => c[0] === 'agent-upserted');
          expect(seenLiveToolName).toBe('box_read_file');
          expect(upsertEvents.length).toBe(2);
        },
        () => {},
      );

      expect(server.db.getAgentRecord(conv.id)?.activeProgress).toBeNull();
    });
  });

  describe('2. shouldRunSemanticLoopCheck false-positive & stuck-loop accuracy', () => {
    it('does not false-trigger across intervening mutating edits (edit A -> test fails -> edit B -> test runs -> read file)', () => {
      const messages: ChatMessage[] = [
        { role: 'user', content: 'Fix bug and verify' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'r0', name: 'box_read_file', arguments: { path: 'src/app.ts' } }] },
        { role: 'tool', toolCallId: 'r0', name: 'box_read_file', content: 'const v = 1;', isError: false },
        { role: 'assistant', content: '', toolCalls: [{ id: 'w1', name: 'box_write_file', arguments: { path: 'src/app.ts', content: 'const v = 2;' } }] },
        { role: 'tool', toolCallId: 'w1', name: 'box_write_file', content: '{"ok":true}', isError: false },
        { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'box_exec', arguments: { command: 'pnpm test' } }] },
        { role: 'tool', toolCallId: 't1', name: 'box_exec', content: '{"exitCode":1,"stderr":"AssertionError: expected 2 to be 3"}', isError: true },
        { role: 'assistant', content: '', toolCalls: [{ id: 'e2', name: 'edit_files_batch', arguments: { edits: [{ path: 'src/app.ts', oldString: '2', newString: '3' }] } }] },
        { role: 'tool', toolCallId: 'e2', name: 'edit_files_batch', content: '{"ok":true}', isError: false },
        { role: 'assistant', content: '', toolCalls: [{ id: 't2', name: 'box_exec', arguments: { command: 'pnpm test' } }] },
        { role: 'tool', toolCallId: 't2', name: 'box_exec', content: '{"exitCode":1,"stderr":"AssertionError: expected 2 to be 3"}', isError: true },
        { role: 'assistant', content: '', toolCalls: [{ id: 'r1', name: 'box_read_file', arguments: { path: 'src/app.ts' } }] },
        { role: 'tool', toolCallId: 'r1', name: 'box_read_file', content: 'const v = 3;', isError: false },
      ];

      expect(shouldRunSemanticLoopCheck({ messages, stepIndex: 5 })).toEqual({ run: false });

      // Pre-edit grep targets do not poison post-edit repeated_search_pattern checks
      const preAndPostSearchMsgs: ChatMessage[] = [
        { role: 'user', content: 'Refactor symbol' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'g0', name: 'box_grep', arguments: { pattern: 'foo', path: 'src', caseInsensitive: false } }] },
        { role: 'tool', toolCallId: 'g0', name: 'box_grep', content: 'src/app.ts:1', isError: false },
        { role: 'assistant', content: '', toolCalls: [{ id: 'm1', name: 'edit_files_batch', arguments: { edits: [{ path: 'src/app.ts', oldString: 'foo', newString: 'bar' }] } }] },
        { role: 'tool', toolCallId: 'm1', name: 'edit_files_batch', content: '{"ok":true}', isError: false },
        { role: 'assistant', content: '', toolCalls: [{ id: 'g1', name: 'box_grep', arguments: { pattern: 'bar', path: 'src' } }] },
        { role: 'tool', toolCallId: 'g1', name: 'box_grep', content: 'src/app.ts:1', isError: false },
        { role: 'assistant', content: '', toolCalls: [{ id: 'g2', name: 'box_grep', arguments: { pattern: 'baz', path: 'src' } }] },
        { role: 'tool', toolCallId: 'g2', name: 'box_grep', content: 'src/other.ts:2', isError: false },
        { role: 'assistant', content: '', toolCalls: [{ id: 'g3', name: 'box_grep', arguments: { pattern: 'foo', path: 'src', filesOnly: true } }] },
        { role: 'tool', toolCallId: 'g3', name: 'box_grep', content: 'src/other.ts', isError: false },
      ];
      expect(shouldRunSemanticLoopCheck({ messages: preAndPostSearchMsgs, stepIndex: 4 })).toEqual({ run: false });
    });

    it('clears consecutive error streak when a mutating edit succeeds in the same step and skips distinct unrelated errors', () => {
      // Two unrelated consecutive tool errors (different tools and different errors)
      const distinctToolErrMsgs: ChatMessage[] = [
        { role: 'user', content: 'Inspect and run tests' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'd1', name: 'box_read_file', arguments: { path: 'missing.ts' } }] },
        { role: 'tool', toolCallId: 'd1', name: 'box_read_file', content: 'ENOENT: no such file or directory', isError: true },
        { role: 'assistant', content: '', toolCalls: [{ id: 'd2', name: 'box_exec', arguments: { command: 'pnpm test' } }] },
        { role: 'tool', toolCallId: 'd2', name: 'box_exec', content: 'AssertionError: expected 1 to equal 2', isError: true },
        { role: 'assistant', content: '', toolCalls: [{ id: 'd3', name: 'box_read_file', arguments: { path: 'ok.ts' } }] },
        { role: 'tool', toolCallId: 'd3', name: 'box_read_file', content: 'ok', isError: false },
      ];
      expect(shouldRunSemanticLoopCheck({ messages: distinctToolErrMsgs.slice(0, 5), stepIndex: 1 })).toEqual({
        run: false,
      });

      // Same tool, distinct unrelated errors on consecutive steps
      const sameToolDistinctErrMsgs: ChatMessage[] = [
        { role: 'user', content: 'Build project' },
        { role: 'assistant', content: '', toolCalls: [{ id: 's0', name: 'box_read_file', arguments: { path: 'package.json' } }] },
        { role: 'tool', toolCallId: 's0', name: 'box_read_file', content: '{}', isError: false },
        { role: 'assistant', content: '', toolCalls: [{ id: 's1', name: 'box_exec', arguments: { command: 'pnpm build' } }] },
        { role: 'tool', toolCallId: 's1', name: 'box_exec', content: "SyntaxError: Unexpected token '}'", isError: true },
        { role: 'assistant', content: '', toolCalls: [{ id: 's2', name: 'box_exec', arguments: { command: 'pnpm test' } }] },
        { role: 'tool', toolCallId: 's2', name: 'box_exec', content: "Error: Cannot find module 'zod'", isError: true },
      ];
      expect(shouldRunSemanticLoopCheck({ messages: sameToolDistinctErrMsgs, stepIndex: 2 })).toEqual({
        run: false,
      });

      // Intervening mutating success inside a step clears earlier error streak
      const clearedByEditMsgs: ChatMessage[] = [
        { role: 'user', content: 'Fix and re-test' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'box_exec', arguments: { command: 'pnpm test' } }] },
        { role: 'tool', toolCallId: 'c1', name: 'box_exec', content: 'TypeError: x is undefined', isError: true },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'c2', name: 'box_write_file', arguments: { path: 'src/x.ts', content: 'export const x = 1;' } },
            { id: 'c3', name: 'box_exec', arguments: { command: 'pnpm test' } },
          ],
        },
        { role: 'tool', toolCallId: 'c2', name: 'box_write_file', content: '{"ok":true}', isError: false },
        { role: 'tool', toolCallId: 'c3', name: 'box_exec', content: 'TypeError: x is undefined', isError: true },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c4', name: 'box_read_file', arguments: { path: 'src/x.ts' } }] },
        { role: 'tool', toolCallId: 'c4', name: 'box_read_file', content: 'export const x = 1;', isError: false },
      ];
      expect(shouldRunSemanticLoopCheck({ messages: clearedByEditMsgs.slice(0, 6), stepIndex: 1 })).toEqual({
        run: false,
      });
    });

    it('still catches genuine 3+ identical normalized consecutive errors and stagnant search loops without edits', () => {
      // 3+ consecutive identical errors differing only by line/column/temp numbers
      const repeatedErrMsgs: ChatMessage[] = [
        { role: 'user', content: 'Run check' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'i1', name: 'box_exec', arguments: { command: 'node check.js --pass=1' } }] },
        { role: 'tool', toolCallId: 'i1', name: 'box_exec', content: 'TypeError: bad input at /tmp/tmp-101/run.js:12:4 (18ms)', isError: true },
        { role: 'assistant', content: '', toolCalls: [{ id: 'i2', name: 'box_exec', arguments: { command: 'node check.js --pass=2' } }] },
        { role: 'tool', toolCallId: 'i2', name: 'box_exec', content: 'TypeError: bad input at /tmp/tmp-202/run.js:19:9 (27ms)', isError: true },
        { role: 'assistant', content: '', toolCalls: [{ id: 'i3', name: 'box_exec', arguments: { command: 'node check.js --pass=3' } }] },
        { role: 'tool', toolCallId: 'i3', name: 'box_exec', content: 'TypeError: bad input at /tmp/tmp-303/run.js:44:2 (31ms)', isError: true },
      ];
      expect(shouldRunSemanticLoopCheck({ messages: repeatedErrMsgs, stepIndex: 2 })).toEqual({
        run: true,
        reason: 'consecutive_errors',
      });

      // Stagnant search loop without any intervening mutating edit
      const stagnantSearchMsgs: ChatMessage[] = [
        { role: 'user', content: 'Find config' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'g1', name: 'box_grep', arguments: { pattern: 'cfg', path: 'src', caseInsensitive: false } }] },
        { role: 'tool', toolCallId: 'g1', name: 'box_grep', content: 'match-a', isError: false },
        { role: 'assistant', content: '', toolCalls: [{ id: 'g2', name: 'box_grep', arguments: { pattern: 'cfg', path: 'src', maxResults: 20 } }] },
        { role: 'tool', toolCallId: 'g2', name: 'box_grep', content: 'match-b', isError: false },
        { role: 'assistant', content: '', toolCalls: [{ id: 'g3', name: 'box_grep', arguments: { pattern: 'cfg', path: 'src', filesOnly: true } }] },
        { role: 'tool', toolCallId: 'g3', name: 'box_grep', content: 'match-c', isError: false },
      ];
      expect(shouldRunSemanticLoopCheck({ messages: stagnantSearchMsgs, stepIndex: 2 })).toEqual({
        run: true,
        reason: 'repeated_search_pattern',
      });
    });
  });
});
