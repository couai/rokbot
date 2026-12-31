import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostLocalBoxClient } from '../src/box/host-local-box.js';
import { EventBus } from '../src/events/bus.js';
import {
  executeToolBatch,
  partitionToolBatches,
  TurnStateHandle,
  TurnSteerController,
  TurnVerificationTracker,
} from '../src/kernel/engine/index.js';
import type { ChatMessage, ToolCall } from '../src/kernel/providers/types.js';
import { ModelRouter } from '../src/kernel/router.js';
import { ToolResultPublisher } from '../src/kernel/tool-results.js';
import type { ToolExecutionResult } from '../src/kernel/tools.js';
import { TurnDelivery } from '../src/kernel/turn-delivery.js';
import { TurnLifecycle } from '../src/kernel/turn-lifecycle.js';
import { createStepTools } from '../src/kernel/turn-step-tools.js';
import { shouldRunSemanticLoopCheck } from '../src/kernel/turn-steps.js';
import { createTurnToolBatch } from '../src/kernel/turn-tool-batch.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const tmpDirs: string[] = [];
const servers: HostServer[] = [];
const serverCleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = 'kernel-w19-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function createMockOpenAiWithDecisionGate(opts: {
  onChat: (body: Record<string, unknown>, chatIndex: number) => {
    text?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  };
  onDecision?: (body: Record<string, unknown>) => string;
}) {
  let chatIdx = 0;
  let decisionCalls = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      if (req.url?.includes('/decisions')) {
        decisionCalls += 1;
        const choice = opts.onDecision ? opts.onDecision(parsed) : 'PROGRESSING';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            answers: { decision: { type: 'choice', choice, confidence: 0.99 } },
          }),
        );
        return;
      }

      const reply = opts.onChat(parsed, chatIdx++);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (reply.text) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply.text } }] })}\n\n`);
      }
      if (reply.toolCalls) {
        reply.toolCalls.forEach((tc, i) => {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: i,
                        id: tc.id,
                        type: 'function',
                        function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
          );
        });
      }
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: reply.toolCalls?.length ? 'tool_calls' : 'stop' }],
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  return new Promise<{
    baseUrl: string;
    getDecisionCalls: () => number;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        getDecisionCalls: () => decisionCalls,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

async function bootTestServer(opts: { baseUrl?: string; forceDemoLlm?: boolean } = {}) {
  const dir = makeTempDir();
  const wsDir = path.join(dir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  const server = createHostServer({
    dataDir: dir,
    host: '127.0.0.1',
    port: 0,
    forceDemoLlm: opts.forceDemoLlm ?? !opts.baseUrl,
    boxMode: 'host',
    hostBoxWorkspaceDir: wsDir,
  });
  servers.push(server);
  await server.start(false);
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  server.db.setHostSettings(admin.id, 'admin', { localToolPermission: 'always' });
  if (opts.baseUrl) {
    server.db.saveModelConfig({
      version: 1,
      providers: [
        {
          id: 'p-mock',
          name: 'Mock',
          apiFormat: 'openai',
          baseUrl: opts.baseUrl,
          apiKey: 'sk-test-1234',
        },
        {
          id: 'p-dec',
          name: 'Decision',
          apiFormat: 'openai',
          baseUrl: opts.baseUrl.replace(/\/v1$/, '/v1beta/openai'),
          apiKey: 'g-test-1234',
        },
      ],
      profiles: [
        {
          id: 'prof-chat',
          name: 'Chat',
          providerId: 'p-mock',
          model: 'mock-gpt',
          contextWindowTokens: 128_000,
        },
        {
          id: 'prof-dec',
          name: 'Decision',
          providerId: 'p-dec',
          model: 'gemini-decision-1',
        },
      ],
      defaultRoute: { profileId: 'prof-chat', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: { decisionGate: { profileId: 'prof-dec', effort: 'default' } },
    });
    server.router.reloadFromDb();
  }
  return { server, dir, wsDir, userId: admin.id };
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (serverCleanups.length > 0) {
    await serverCleanups.pop()!();
  }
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

describe('kernel loop gating & disjoint mutating file batch concurrency (w19)', () => {
  describe('1. stagnation-gated decideSemanticLoopProgress', () => {
    it('does not trigger on healthy forward-progressing turns across steps 0..11, including chunked reads and verify reads', () => {
      const messages: ChatMessage[] = [{ role: 'user', content: 'Refactor modules and verify' }];
      const forwardSteps: Array<{ tc: ToolCall; out: string }> = [
        { tc: { id: 's0', name: 'box_list_files', arguments: { path: 'src' } }, out: '["a.ts","b.ts"]' },
        { tc: { id: 's1', name: 'box_read_file', arguments: { path: 'src/a.ts', offset: 0 } }, out: 'chunk-0' },
        { tc: { id: 's2', name: 'box_read_file', arguments: { path: 'src/a.ts', offset: 1024 } }, out: 'chunk-1' },
        { tc: { id: 's3', name: 'box_edit_file', arguments: { path: 'src/a.ts', oldString: 'x', newString: 'y' } }, out: '{"ok":true}' },
        { tc: { id: 's4', name: 'box_read_file', arguments: { path: 'src/a.ts', offset: 0 } }, out: 'y-updated' },
        { tc: { id: 's5', name: 'box_read_file', arguments: { path: 'src/b.ts' } }, out: 'content-b' },
        { tc: { id: 's6', name: 'box_write_file', arguments: { path: 'src/c.ts', content: 'export const c = 1;' } }, out: '{"ok":true}' },
        { tc: { id: 's7', name: 'box_grep', arguments: { pattern: 'oldName', path: 'src' } }, out: 'src/d.ts:1' },
        { tc: { id: 's8', name: 'box_grep', arguments: { pattern: 'newName', path: 'src' } }, out: 'src/a.ts:1' },
        { tc: { id: 's9', name: 'box_exec', arguments: { command: 'pnpm test' } }, out: '10 passed' },
        { tc: { id: 's10', name: 'box_exec', arguments: { command: 'pnpm typecheck' } }, out: 'ok' },
      ];

      for (let idx = 0; idx < forwardSteps.length; idx++) {
        const { tc, out } = forwardSteps[idx]!;
        messages.push({ role: 'assistant', content: '', toolCalls: [tc] });
        messages.push({ role: 'tool', toolCallId: tc.id, name: tc.name, content: out, isError: false });
        expect(shouldRunSemanticLoopCheck({ messages, stepIndex: idx })).toEqual({ run: false });
      }

      // High step-budget fallback still triggers cleanly at stepIndex >= 12 on interval 4
      messages.push({
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 's11', name: 'box_read_file', arguments: { path: 'src/e.ts' } }],
      });
      messages.push({ role: 'tool', toolCallId: 's11', name: 'box_read_file', content: 'content-e', isError: false });
      expect(shouldRunSemanticLoopCheck({ messages, stepIndex: 12 })).toEqual({
        run: true,
        reason: 'high_step_fallback',
      });
      expect(shouldRunSemanticLoopCheck({ messages, stepIndex: 13 })).toEqual({ run: false });
    });

    it('triggers on consecutive failures, repeated normalized signatures, identical outputs, and stagnant search patterns', () => {
      // Consecutive tool errors
      const errMsgs: ChatMessage[] = [
        { role: 'user', content: 'Fix build' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'e1', name: 'box_exec', arguments: { command: 'pnpm build' } }] },
        { role: 'tool', toolCallId: 'e1', name: 'box_exec', content: 'err 1', isError: true },
        { role: 'assistant', content: '', toolCalls: [{ id: 'e2', name: 'box_exec', arguments: { command: 'pnpm build --force' } }] },
        { role: 'tool', toolCallId: 'e2', name: 'box_exec', content: 'err 2', isError: true },
      ];
      expect(shouldRunSemanticLoopCheck({ messages: errMsgs, stepIndex: 1 })).toEqual({
        run: true,
        reason: 'consecutive_errors',
      });

      // Repeated normalized signature (./src/a.ts vs /workspace/src/a.ts, non-consecutive A -> B -> A)
      const repeatSigMsgs: ChatMessage[] = [
        { role: 'user', content: 'Inspect files' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'r1', name: 'box_read_file', arguments: { path: './src/a.ts' } }] },
        { role: 'tool', toolCallId: 'r1', name: 'box_read_file', content: 'alpha', isError: false },
        { role: 'assistant', content: '', toolCalls: [{ id: 'r2', name: 'box_read_file', arguments: { path: 'src/b.ts' } }] },
        { role: 'tool', toolCallId: 'r2', name: 'box_read_file', content: 'beta', isError: false },
        { role: 'assistant', content: '', toolCalls: [{ id: 'r3', name: 'box_read_file', arguments: { path: '/workspace/src/a.ts' } }] },
        { role: 'tool', toolCallId: 'r3', name: 'box_read_file', content: 'alpha-2', isError: false },
      ];
      expect(shouldRunSemanticLoopCheck({ messages: repeatSigMsgs, stepIndex: 2 })).toEqual({
        run: true,
        reason: 'repeated_signature',
      });

      // Identical consecutive non-mutating outputs even when args vary
      const sameOutMsgs: ChatMessage[] = [
        { role: 'user', content: 'Search' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'o1', name: 'box_grep', arguments: { pattern: 'foo', path: 'src' } }] },
        { role: 'tool', toolCallId: 'o1', name: 'box_grep', content: '{"matches":[]}', isError: false },
        { role: 'assistant', content: '', toolCalls: [{ id: 'o2', name: 'box_grep', arguments: { pattern: 'foo2', path: 'lib' } }] },
        { role: 'tool', toolCallId: 'o2', name: 'box_grep', content: '{"matches":[]}', isError: false },
      ];
      expect(shouldRunSemanticLoopCheck({ messages: sameOutMsgs, stepIndex: 1 })).toEqual({
        run: true,
        reason: 'identical_outputs',
      });

      // Stagnant search/read pattern without new targets across 3 steps (different outputs so identical_outputs does not fire)
      const searchStagnantMsgs: ChatMessage[] = [
        { role: 'user', content: 'Find symbol' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'g1', name: 'box_grep', arguments: { pattern: 'tok', path: 'src', caseInsensitive: false } }] },
        { role: 'tool', toolCallId: 'g1', name: 'box_grep', content: 'res-1', isError: false },
        { role: 'assistant', content: '', toolCalls: [{ id: 'g2', name: 'box_grep', arguments: { pattern: 'tok', path: 'src', maxResults: 50 } }] },
        { role: 'tool', toolCallId: 'g2', name: 'box_grep', content: 'res-2', isError: false },
        { role: 'assistant', content: '', toolCalls: [{ id: 'g3', name: 'box_grep', arguments: { pattern: 'tok', path: 'src', filesOnly: true } }] },
        { role: 'tool', toolCallId: 'g3', name: 'box_grep', content: 'res-3', isError: false },
      ];
      expect(shouldRunSemanticLoopCheck({ messages: searchStagnantMsgs, stepIndex: 2 })).toEqual({
        run: true,
        reason: 'repeated_search_pattern',
      });
    });

    it('skips decisionGate across an 8-step forward-progressing turn end-to-end, while invoking it on a stagnant turn', async () => {
      let mode: 'progress' | 'stagnant' = 'progress';
      let stagnantStep = 0;
      const mock = await createMockOpenAiWithDecisionGate({
        onChat: (_body, idx) => {
          if (mode === 'progress') {
            if (idx < 8) {
              return {
                toolCalls: [
                  {
                    id: `p-${idx}`,
                    name: 'box_write_file',
                    arguments: { path: `file-${idx}.txt`, content: `step-${idx}` },
                  },
                ],
              };
            }
            return { text: 'All 8 files written.' };
          }
          // Stagnant mode: repeated non-periodic failing commands (step 0 & step 1 fail -> triggers semantic gate!)
          const step = stagnantStep++;
          if (step === 0) {
            return {
              toolCalls: [{ id: 'st-0', name: 'box_exec', arguments: { command: 'ls /nonexistent-w19-a' } }],
            };
          }
          if (step === 1) {
            return {
              toolCalls: [{ id: 'st-1', name: 'box_exec', arguments: { command: 'ls /nonexistent-w19-b' } }],
            };
          }
          return { text: 'Stopped after detecting failure loop.' };
        },
        onDecision: () => 'STUCK_LOOP',
      });
      serverCleanups.push(mock.close);

      const { server, userId } = await bootTestServer({ baseUrl: mock.baseUrl });
      server.connectors.setBotToolPermissions('main', {
        connectors: { box: 'allow' },
        tools: { box_write_file: 'allow', box_exec: 'allow' },
      });

      // 1) 8-step forward-progressing turn (previously triggered decisionGate at step 6) -> 0 decisionGate calls!
      await server.kernel.executeTurn('main', userId, 'Write 8 distinct files');
      expect(mock.getDecisionCalls()).toBe(0);
      expect(server.router.getRoutingLog().some((l) => l.scenario === 'semanticLoop')).toBe(false);

      // 2) Stagnant turn with 2 consecutive tool failures -> invokes decisionGate and injects loop reminder
      mode = 'stagnant';
      await server.kernel.executeTurn('main', userId, 'Check missing directory');
      expect(mock.getDecisionCalls()).toBe(1);
      expect(
        server.router.getRoutingLog().some((l) => l.scenario === 'semanticLoop' && l.label === 'STUCK_LOOP'),
      ).toBe(true);
    });
  });

  describe('2. disjoint mutating file tool concurrency & deterministic ordering', () => {
    it('partitions disjoint mutating file tools into concurrent batches and serializes overlapping paths and barriers', () => {
      const calls: ToolCall[] = [
        { id: 'c0', name: 'box_read_file', arguments: { path: 'r.ts' } },
        { id: 'c1', name: 'box_write_file', arguments: { path: 'a.ts', content: '1' } },
        { id: 'c2', name: 'box_edit_file', arguments: { path: 'b.ts', oldString: 'x', newString: 'y' } },
        { id: 'c3', name: 'box_write_file', arguments: { path: './a.ts', content: '2' } }, // overlaps c1
        { id: 'c4', name: 'box_mkdir', arguments: { path: 'sub' } },
        { id: 'c5', name: 'box_write_file', arguments: { path: 'sub/nested.ts', content: '3' } }, // overlaps c4
        { id: 'c6', name: 'box_exec', arguments: { command: 'echo hi' } }, // barrier
        { id: 'c7', name: 'box_apply_patch', arguments: { edits: [{ path: 'p.ts', newString: 'p' }] } },
        { id: 'c8', name: 'box_apply_edits', arguments: { edits: [{ path: 'q.ts', content: 'q' }] } },
        { id: 'c9', name: 'RollbackTurnFiles', arguments: { requestIds: ['req-1'] } }, // barrier
      ];

      const pathKey = (tc: ToolCall): string[] | null => {
        if (tc.name === 'box_read_file' || tc.name === 'box_write_file' || tc.name === 'box_edit_file' || tc.name === 'box_mkdir') {
          return [String(tc.arguments.path ?? '').replace(/^\.\//, '')];
        }
        if (tc.name === 'box_apply_patch' || tc.name === 'box_apply_edits') {
          return (tc.arguments.edits as Array<{ path: string }>).map((e) => e.path.replace(/^\.\//, ''));
        }
        return null;
      };
      const concurrentSet = new Set([
        'box_read_file',
        'box_write_file',
        'box_edit_file',
        'box_mkdir',
        'box_apply_patch',
        'box_apply_edits',
      ]);

      const partitions = partitionToolBatches(calls, {
        isConcurrentSafe: (tc) => concurrentSet.has(tc.name),
        canShareConcurrentBatch: (batch, cand) => {
          const candPaths = pathKey(cand) ?? [];
          for (const ex of batch) {
            for (const p1 of pathKey(ex) ?? []) {
              for (const p2 of candPaths) {
                if (p1 === p2 || p2.startsWith(`${p1}/`) || p1.startsWith(`${p2}/`)) return false;
              }
            }
          }
          return true;
        },
      });

      expect(
        partitions.map((p) => ({
          concurrent: p.concurrent,
          ids: p.items.map((x) => x.tc.id),
        })),
      ).toEqual([
        { concurrent: true, ids: ['c0', 'c1', 'c2'] },
        { concurrent: true, ids: ['c3', 'c4'] },
        { concurrent: true, ids: ['c5'] },
        { concurrent: false, ids: ['c6'] },
        { concurrent: true, ids: ['c7', 'c8'] },
        { concurrent: false, ids: ['c9'] },
      ]);
    });

    it('executes disjoint box_write_file and box_edit_file concurrently via createTurnToolBatch while preserving deterministic transcript order', async () => {
      const { server, wsDir, userId } = await bootTestServer();
      const conv = server.db.getAgentRecord('main')!;
      server.db.updateAgentFields(conv.id, { isRunning: true });
      server.connectors.setBotToolPermissions('main', {
        connectors: { box: 'allow' },
        tools: {
          box_write_file: 'allow',
          box_edit_file: 'allow',
          box_apply_patch: 'allow',
          box_apply_edits: 'allow',
          box_mkdir: 'allow',
          box_read_file: 'allow',
        },
      });

      fs.writeFileSync(path.join(wsDir, 'edit-target.txt'), 'hello old world');
      fs.writeFileSync(path.join(wsDir, 'patch-target.txt'), 'before patch');

      let inFlight = 0;
      let peakInFlight = 0;
      const origWrite = HostLocalBoxClient.prototype.writeFileChunk;
      vi.spyOn(HostLocalBoxClient.prototype, 'writeFileChunk').mockImplementation(async function (
        this: HostLocalBoxClient,
        req,
      ) {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        // Make the first file slowest so out-of-order completion is exercised
        const delayMs = req.path.includes('first.txt') ? 60 : 15;
        await new Promise((r) => setTimeout(r, delayMs));
        try {
          return await origWrite.call(this, req);
        } finally {
          inFlight -= 1;
        }
      });

      const toolCalls: ToolCall[] = [
        { id: 'tc-0', name: 'box_write_file', arguments: { path: 'first.txt', content: 'content-0' } },
        {
          id: 'tc-1',
          name: 'box_edit_file',
          arguments: { path: 'edit-target.txt', oldString: 'old', newString: 'new' },
        },
        {
          id: 'tc-2',
          name: 'box_apply_patch',
          arguments: { edits: [{ path: 'patch-target.txt', oldString: 'before', newString: 'after' }] },
        },
        {
          id: 'tc-3',
          name: 'box_apply_edits',
          arguments: { edits: [{ path: 'edits-target.txt', content: 'content-3' }] },
        },
        { id: 'tc-4', name: 'box_mkdir', arguments: { path: 'new-dir' } },
      ];

      const turns = new TurnLifecycle();
      const messages: ChatMessage[] = [{ role: 'user', content: 'Mutate disjoint files' }];
      const delivery = new TurnDelivery(turns, conv.id, false);
      const recordedIds: string[] = [];
      const origRecord = delivery.recordToolResult.bind(delivery);
      vi.spyOn(delivery, 'recordToolResult').mockImplementation((tc, res) => {
        recordedIds.push(tc.id);
        return origRecord(tc, res);
      });

      await turns.enqueue(
        conv.id,
        async (turn) => {
          const stepSignal = new AbortController().signal;
          const offeredTools = server.kernel.tools.getToolsForAgent(conv.id, userId);
          const stepTools = createStepTools(server.kernel.tools, {
            speaker: conv,
            userId,
            convId: conv.id,
            requestId: 'req-w19-disjoint',
            offeredTools,
            modelSupportsVision: false,
            offeredToolNames: new Set(offeredTools.map((t) => t.name)),
            stepSignal,
          });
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
              requestId: 'req-w19-disjoint',
              isGroup: false,
              turn,
              stepSignal,
              turnState: new TurnStateHandle({ maxSteps: 8 }),
              steerHandle: null,
              turnTaskIntent: 'Mutate disjoint files',
              toolCallCount: toolCalls.length,
              messages,
              toolCalls,
              stepTools,
              timeoutSuspension: { suspend: () => () => {} } as never,
              delivery,
              verificationTracker: new TurnVerificationTracker(),
            },
          );
          try {
            const res = await batch.run();
            expect(res.paused).toBe(false);
          } finally {
            batch.dispose();
          }
        },
        () => {},
      );

      // Concurrent execution genuinely overlapped!
      expect(peakInFlight).toBeGreaterThanOrEqual(2);

      // Filesystem effects all landed cleanly
      expect(fs.readFileSync(path.join(wsDir, 'first.txt'), 'utf8')).toBe('content-0');
      expect(fs.readFileSync(path.join(wsDir, 'edit-target.txt'), 'utf8')).toBe('hello new world');
      expect(fs.readFileSync(path.join(wsDir, 'patch-target.txt'), 'utf8')).toBe('after patch');
      expect(fs.readFileSync(path.join(wsDir, 'edits-target.txt'), 'utf8')).toBe('content-3');
      expect(fs.statSync(path.join(wsDir, 'new-dir')).isDirectory()).toBe(true);

      // Strict deterministic replay order in messages, delivery, and transcript tool-result rows
      expect(recordedIds).toEqual(['tc-0', 'tc-1', 'tc-2', 'tc-3', 'tc-4']);
      expect(messages.slice(1).map((m) => (m.role === 'tool' ? m.toolCallId : ''))).toEqual([
        'tc-0',
        'tc-1',
        'tc-2',
        'tc-3',
        'tc-4',
      ]);
      const trEntries = server.db
        .getTranscriptTail(conv.id, undefined, 50)
        .entries.filter((e) => e.kind === 'tool-result');
      expect(trEntries.map((e) => (e as { toolCallId: string }).toolCallId)).toEqual([
        'tc-0',
        'tc-1',
        'tc-2',
        'tc-3',
        'tc-4',
      ]);
    });

    it('serializes overlapping mutating/reading paths (including ./ and /workspace aliases) so later edits observe earlier writes', async () => {
      const { server, wsDir, userId } = await bootTestServer();
      const conv = server.db.getAgentRecord('main')!;
      server.db.updateAgentFields(conv.id, { isRunning: true });
      server.connectors.setBotToolPermissions('main', {
        connectors: { box: 'allow' },
        tools: { box_write_file: 'allow', box_edit_file: 'allow', box_read_file: 'allow' },
      });

      let inFlight = 0;
      let peakInFlight = 0;
      const origRead = HostLocalBoxClient.prototype.readFileChunk;
      const origWrite = HostLocalBoxClient.prototype.writeFileChunk;
      vi.spyOn(HostLocalBoxClient.prototype, 'readFileChunk').mockImplementation(async function (
        this: HostLocalBoxClient,
        filePath,
        offset,
        length,
        hash,
      ) {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        try {
          return await origRead.call(this, filePath, offset, length, hash);
        } finally {
          inFlight -= 1;
        }
      });
      vi.spyOn(HostLocalBoxClient.prototype, 'writeFileChunk').mockImplementation(async function (
        this: HostLocalBoxClient,
        req,
      ) {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 25));
        try {
          return await origWrite.call(this, req);
        } finally {
          inFlight -= 1;
        }
      });

      const toolCalls: ToolCall[] = [
        { id: 'ov-0', name: 'box_write_file', arguments: { path: 'shared.txt', content: 'v1' } },
        {
          id: 'ov-1',
          name: 'box_edit_file',
          arguments: { path: './shared.txt', oldString: 'v1', newString: 'v2' },
        },
        { id: 'ov-2', name: 'box_read_file', arguments: { path: '/workspace/shared.txt' } },
      ];

      const turns = new TurnLifecycle();
      const messages: ChatMessage[] = [{ role: 'user', content: 'Overlap test' }];
      const delivery = new TurnDelivery(turns, conv.id, false);

      await turns.enqueue(
        conv.id,
        async (turn) => {
          const stepSignal = new AbortController().signal;
          const offeredTools = server.kernel.tools.getToolsForAgent(conv.id, userId);
          const stepTools = createStepTools(server.kernel.tools, {
            speaker: conv,
            userId,
            convId: conv.id,
            requestId: 'req-w19-overlap',
            offeredTools,
            modelSupportsVision: false,
            offeredToolNames: new Set(offeredTools.map((t) => t.name)),
            stepSignal,
          });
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
              requestId: 'req-w19-overlap',
              isGroup: false,
              turn,
              stepSignal,
              turnState: new TurnStateHandle({ maxSteps: 8 }),
              steerHandle: null,
              turnTaskIntent: 'Overlap test',
              toolCallCount: toolCalls.length,
              messages,
              toolCalls,
              stepTools,
              timeoutSuspension: { suspend: () => () => {} } as never,
              delivery,
              verificationTracker: new TurnVerificationTracker(),
            },
          );
          try {
            const res = await batch.run();
            expect(res.paused).toBe(false);
          } finally {
            batch.dispose();
          }
        },
        () => {},
      );

      expect(peakInFlight).toBe(1);
      expect(fs.readFileSync(path.join(wsDir, 'shared.txt'), 'utf8')).toBe('v2');
      const lastToolMsg = messages.at(-1);
      expect(lastToolMsg?.role).toBe('tool');
      expect(String(lastToolMsg?.content)).toContain('v2');
    });

    it('keeps mutating file tools sequential when LLM autoReviewInstructions may pause for approval', async () => {
      const mock = await createMockOpenAiWithDecisionGate({
        onChat: () => ({ text: '{"decision":"ALLOW","blocked_effect":"none","outbound_authorization":"not_outbound","reason":"ok","action_description":""}' }),
      });
      serverCleanups.push(mock.close);
      const { server, wsDir, userId } = await bootTestServer({ baseUrl: mock.baseUrl });
      server.db.setHostSettings(userId, 'admin', {
        localToolPermission: 'always',
        autoReviewInstructions: {
          isEnabled: true,
          allowInstructions: ['allow writing txt files'],
          blockInstructions: ['block destructive deletes'],
        },
      });
      const conv = server.db.getAgentRecord('main')!;
      server.db.updateAgentFields(conv.id, { isRunning: true });
      server.connectors.setBotToolPermissions('main', {
        connectors: { box: 'allow' },
        tools: { box_write_file: 'allow' },
      });

      let inFlight = 0;
      let peakInFlight = 0;
      const origWrite = HostLocalBoxClient.prototype.writeFileChunk;
      vi.spyOn(HostLocalBoxClient.prototype, 'writeFileChunk').mockImplementation(async function (
        this: HostLocalBoxClient,
        req,
      ) {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 20));
        try {
          return await origWrite.call(this, req);
        } finally {
          inFlight -= 1;
        }
      });

      const toolCalls: ToolCall[] = [
        { id: 'ar-0', name: 'box_write_file', arguments: { path: 'ar-a.txt', content: 'a' } },
        { id: 'ar-1', name: 'box_write_file', arguments: { path: 'ar-b.txt', content: 'b' } },
      ];

      const turns = new TurnLifecycle();
      await turns.enqueue(
        conv.id,
        async (turn) => {
          const stepSignal = new AbortController().signal;
          const offeredTools = server.kernel.tools.getToolsForAgent(conv.id, userId);
          const stepTools = createStepTools(server.kernel.tools, {
            speaker: conv,
            userId,
            convId: conv.id,
            requestId: 'req-w19-autoreview',
            offeredTools,
            modelSupportsVision: false,
            offeredToolNames: new Set(offeredTools.map((t) => t.name)),
            stepSignal,
          });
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
              requestId: 'req-w19-autoreview',
              isGroup: false,
              turn,
              stepSignal,
              turnState: new TurnStateHandle({ maxSteps: 8 }),
              steerHandle: null,
              turnTaskIntent: 'Auto-review serialization',
              toolCallCount: toolCalls.length,
              messages: [{ role: 'user', content: 'Write files' }],
              toolCalls,
              stepTools,
              timeoutSuspension: { suspend: () => () => {} } as never,
              delivery: new TurnDelivery(turns, conv.id, false),
              verificationTracker: new TurnVerificationTracker(),
            },
          );
          try {
            const res = await batch.run();
            expect(res.paused).toBe(false);
          } finally {
            batch.dispose();
          }
        },
        () => {},
      );

      expect(peakInFlight).toBe(1);
      expect(fs.readFileSync(path.join(wsDir, 'ar-a.txt'), 'utf8')).toBe('a');
      expect(fs.readFileSync(path.join(wsDir, 'ar-b.txt'), 'utf8')).toBe('b');
    });
  });

  describe('3. coalesced publishActiveProgress DB queries', () => {
    it('coalesces publishActiveProgress and group clearGroupCallEntries DB queries across a 6-tool concurrent batch while preserving visibility', async () => {
      const { server, userId } = await bootTestServer();
      const conv = server.db.getAgentRecord('main')!;
      server.db.updateAgentFields(conv.id, { isRunning: true });

      const getWorkersSpy = vi.spyOn(server.db, 'getLiveWorkersForAgent');
      const getJobsSpy = vi.spyOn(server.db, 'getLiveBackgroundJobsForAgent');
      const updateAgentSpy = vi.spyOn(server.db, 'updateAgentFields');
      const recomputeSpy = vi.spyOn(server.db, 'recomputeActiveProgress');
      const busSpy = vi.spyOn(server.bus, 'publish');

      const toolCalls: ToolCall[] = Array.from({ length: 6 }, (_, i) => ({
        id: `p-${i}`,
        name: 'box_read_file',
        arguments: { path: `f-${i}.txt` },
      }));

      const turns = new TurnLifecycle();
      const execRes: ToolExecutionResult = { output: { ok: true }, isError: false };
      let resolvedCount = 0;

      await turns.enqueue(
        conv.id,
        async (turn) => {
          const stepSignal = new AbortController().signal;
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
              requestId: 'req-w19-coalesce',
              isGroup: false,
              turn,
              stepSignal,
              turnState: new TurnStateHandle({ maxSteps: 8 }),
              steerHandle: null,
              turnTaskIntent: 'Batch read',
              toolCallCount: toolCalls.length,
              messages: [{ role: 'user', content: 'Read 6 files' }],
              toolCalls,
              stepTools: {
                isReadOnly: () => true,
                checkAutoReview: () => ({ required: false, blocked: false, approvalType: '', actionSignature: '' }),
                read: async () => {
                  await Promise.resolve();
                  resolvedCount += 1;
                  return execRes;
                },
                executeApproved: async () => execRes,
                discardAll: () => {},
              } as never,
              timeoutSuspension: { suspend: () => () => {} } as never,
              delivery: new TurnDelivery(turns, conv.id, false),
              verificationTracker: new TurnVerificationTracker(),
            },
          );
          getWorkersSpy.mockClear();
          getJobsSpy.mockClear();
          updateAgentSpy.mockClear();
          recomputeSpy.mockClear();
          busSpy.mockClear();
          try {
            const res = await batch.run();
            expect(res.paused).toBe(false);
          } finally {
            batch.dispose();
          }
          expect(resolvedCount).toBe(6);
          const upsertEvents = busSpy.mock.calls.filter((c) => c[0] === 'agent-upserted');
          expect(upsertEvents.length).toBe(2);
          // 1 leading publish + 1 clearGroupCallEntries write + 1 internal recomputeActiveProgress write
          expect(updateAgentSpy).toHaveBeenCalledTimes(3);
          expect(recomputeSpy).toHaveBeenCalledTimes(1);
          expect(getWorkersSpy.mock.calls.length).toBeLessThanOrEqual(4);
          expect(getJobsSpy.mock.calls.length).toBeLessThanOrEqual(3);
        },
        () => {},
      );

      expect(server.db.getAgentRecord(conv.id)?.activeProgress).toBeNull();
    });

    it('still publishes trailing activeProgress update when a concurrent tool batch stays active past the coalesce window', async () => {
      const { server, userId } = await bootTestServer();
      const conv = server.db.getAgentRecord('main')!;
      server.db.updateAgentFields(conv.id, { isRunning: true });

      const busSpy = vi.spyOn(server.bus, 'publish');
      const toolCalls: ToolCall[] = [
        { id: 'slow-0', name: 'box_read_file', arguments: { path: 'slow-0.txt' } },
        { id: 'slow-1', name: 'box_read_file', arguments: { path: 'slow-1.txt' } },
      ];
      const turns = new TurnLifecycle();
      let seenLiveDuringRun: unknown = null;

      await turns.enqueue(
        conv.id,
        async (turn) => {
          const stepSignal = new AbortController().signal;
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
              requestId: 'req-w19-slow-vis',
              isGroup: false,
              turn,
              stepSignal,
              turnState: new TurnStateHandle({ maxSteps: 8 }),
              steerHandle: null,
              turnTaskIntent: 'Slow batch read',
              toolCallCount: toolCalls.length,
              messages: [{ role: 'user', content: 'Read 2 slow files' }],
              toolCalls,
              stepTools: {
                isReadOnly: () => true,
                checkAutoReview: () => ({ required: false, blocked: false, approvalType: '', actionSignature: '' }),
                read: async () => {
                  await new Promise((r) => setTimeout(r, 70));
                  seenLiveDuringRun = server.db.getAgentRecord(conv.id)?.activeProgress;
                  return { output: { ok: true }, isError: false };
                },
                executeApproved: async () => ({ output: { ok: true }, isError: false }),
                discardAll: () => {},
              } as never,
              timeoutSuspension: { suspend: () => () => {} } as never,
              delivery: new TurnDelivery(turns, conv.id, false),
              verificationTracker: new TurnVerificationTracker(),
            },
          );
          try {
            const res = await batch.run();
            expect(res.paused).toBe(false);
          } finally {
            batch.dispose();
          }
        },
        () => {},
      );

      expect((seenLiveDuringRun as { liveStep?: { toolName?: string } } | null)?.liveStep?.toolName).toBe(
        'box_read_file',
      );
      const upsertEvents = busSpy.mock.calls.filter((c) => c[0] === 'agent-upserted');
      // Leading (slow-0) + trailing after 40ms (slow-1) + cleanup = 3
      expect(upsertEvents.length).toBe(3);
      expect(server.db.getAgentRecord(conv.id)?.activeProgress).toBeNull();
    });
  });
});
