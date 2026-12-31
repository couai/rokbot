import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TurnStateHandle, TurnVerificationTracker } from '../src/kernel/engine/index.js';
import type { ToolCall } from '../src/kernel/providers/types.js';
import { ToolResultPublisher } from '../src/kernel/tool-results.js';
import { TurnDelivery } from '../src/kernel/turn-delivery.js';
import { buildKickoffStatusText, createInFlightKickoffGuard } from '../src/kernel/turn-kickoff.js';
import { TurnLifecycle } from '../src/kernel/turn-lifecycle.js';
import { createReplyBuffer } from '../src/kernel/turn-reply-buffer.js';
import { createTurnToolBatch } from '../src/kernel/turn-tool-batch.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const tmpDirs: string[] = [];
const servers: HostServer[] = [];

function makeTempDir(prefix = 'rokbot-w34-'): string {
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
  fs.writeFileSync(path.join(wsDir, 'sample.ts'), 'export const x = 1;\n');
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

describe('Wave 34: kickoff, delivery, and tool-batch semantic label fixes', () => {
  describe('1. Suppressed pre-tool draft must not block kickoff under streamingReplies: false', () => {
    it('does not set streamingVisible on !live append when flushPreTool suppresses the draft', () => {
      const { server } = (() => {
        const dir = makeTempDir();
        const wsDir = path.join(dir, 'workspace');
        fs.mkdirSync(wsDir, { recursive: true });
        const s = createHostServer({
          dataDir: dir,
          host: '127.0.0.1',
          port: 0,
          forceDemoLlm: true,
          boxMode: 'host',
          hostBoxWorkspaceDir: wsDir,
        });
        servers.push(s);
        s.auth.setupFirstRun({ username: 'admin', password: 'password123' });
        return { server: s };
      })();

      const conv = server.db.getAgentRecord('main')!;
      const delivery = new TurnDelivery(server.kernel.turns, conv.id, false);
      const abort = new AbortController();

      // Simulate an already-delivered SendToUser message with subsequent work
      delivery.recordBatch(
        [
          makeToolCall('SendToUser', 'tc-send', { content: 'Already delivered text.' }),
          makeToolCall('box_read_file', 'tc-work', { path: 'sample.ts' }),
        ],
        {
          toolOutcomeOkById: new Map([
            ['tc-send', true],
            ['tc-work', true],
          ]),
          toolOutcomeRawById: new Map([
            ['tc-send', { ok: true }],
            ['tc-work', { ok: true }],
          ]),
        },
        0,
      );

      const reply = createReplyBuffer(
        { db: server.db, bus: server.bus },
        {
          conversation: conv,
          speaker: conv,
          userId: conv.ownerUserId,
          requestId: 'req-suppressed-draft',
          isGroup: false,
          streamingRepliesEnabled: false,
          isSilenceAllowedTurn: false,
          delivery,
          verifyingReply: false,
        },
        abort.signal,
        () => {},
      );

      // Buffered under !live, then suppressed by flushPreTool (alreadyDelivered)
      reply.append('Already delivered text.');
      expect(delivery.streamingVisible).toBe(false);
      expect(delivery.hasAnyVisibleOrKickoff).toBe(false);

      reply.flushPreTool();
      expect(delivery.visible).toBe(false);
      expect(delivery.streamingVisible).toBe(false);
      expect(delivery.hasAnyVisibleOrKickoff).toBe(false);

      // Kickoff guard should NOT be blocked by the suppressed !live draft
      vi.stubEnv('ROKBOT_PRE_TOOL_KICKOFF_GRACE_MS', '0');
      const guard = createInFlightKickoffGuard(
        { db: server.db, bus: server.bus },
        {
          convId: conv.id,
          ownerUserId: conv.ownerUserId,
          requestId: 'req-suppressed-draft',
          delivery,
          isGroup: false,
          isHiddenTurn: false,
          isDemoLlmMode: () => false,
          getTargetUserPrompt: () => 'Check sample.ts',
        },
      );
      guard.armForToolBatch([makeToolCall('box_read_files', 'tc-2', { paths: ['sample.ts'] })], 1);
      expect(delivery.inFlightKickoffSent).toBe(true);
      guard.dispose();
    });

    it('clears streamingVisible when an unfinalized live draft is removed (e.g. discard-prefix-as-reasoning)', () => {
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
      server.auth.setupFirstRun({ username: 'admin', password: 'password123' });

      const conv = server.db.getAgentRecord('main')!;
      const delivery = new TurnDelivery(server.kernel.turns, conv.id, false);
      const abort = new AbortController();

      const reply = createReplyBuffer(
        { db: server.db, bus: server.bus },
        {
          conversation: conv,
          speaker: conv,
          userId: conv.ownerUserId,
          requestId: 'req-live-remove',
          isGroup: false,
          streamingRepliesEnabled: true,
          isSilenceAllowedTurn: false,
          delivery,
          verifyingReply: false,
        },
        abort.signal,
        () => {},
      );

      reply.append('Prefilled reasoning leaked before </think>');
      expect(delivery.streamingVisible).toBe(true);
      expect(delivery.hasAnyVisibleOrKickoff).toBe(true);
      expect(reply.draft.entryId).toBeTruthy();

      reply.remove();
      expect(delivery.streamingVisible).toBe(false);
      expect(delivery.hasAnyVisibleOrKickoff).toBe(false);
      expect(reply.draft.entryId).toBeNull();
    });

    it('tolerates minimal delivery mocks lacking clearStreamingVisible during remove()', () => {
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
      server.auth.setupFirstRun({ username: 'admin', password: 'password123' });

      const conv = server.db.getAgentRecord('main')!;
      const minimalDelivery = {
        toolDeliveries: 0,
        explicitDeliveries: 0,
        workAfterDelivery: false,
        alreadyDelivered: () => false,
        recordVisibleReply: () => {},
      } as unknown as TurnDelivery;

      const reply = createReplyBuffer(
        { db: server.db, bus: server.bus },
        {
          conversation: conv,
          speaker: conv,
          userId: conv.ownerUserId,
          requestId: 'req-minimal-delivery',
          isGroup: false,
          streamingRepliesEnabled: false,
          isSilenceAllowedTurn: false,
          delivery: minimalDelivery,
          verifyingReply: false,
        },
        new AbortController().signal,
        () => {},
      );

      reply.append('Draft');
      expect(() => reply.remove()).not.toThrow();
    });
  });

  describe('2. Kickoff timer race on abort / deleted agent', () => {
    it('does not emit when turn signal or stepSignal aborts before timer fires', () => {
      vi.useFakeTimers();
      vi.stubEnv('ROKBOT_PRE_TOOL_KICKOFF_GRACE_MS', '50');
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
      server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
      const conv = server.db.getAgentRecord('main')!;

      // (a) Turn signal aborted before timer callback fires
      const turnAbort = new AbortController();
      const deliveryA = new TurnDelivery(server.kernel.turns, conv.id, false);
      const guardA = createInFlightKickoffGuard(
        { db: server.db, bus: server.bus },
        {
          convId: conv.id,
          ownerUserId: conv.ownerUserId,
          requestId: 'req-abort-turn',
          delivery: deliveryA,
          isGroup: false,
          isHiddenTurn: false,
          signal: turnAbort.signal,
          isAgentAlive: () => true,
          isDemoLlmMode: () => false,
          getTargetUserPrompt: () => 'Read file',
        },
      );
      guardA.armForToolBatch([makeToolCall('box_read_files', 'tc-a', { paths: ['sample.ts'] })], 0);
      turnAbort.abort();
      vi.advanceTimersByTime(100);
      expect(deliveryA.inFlightKickoffSent).toBe(false);
      guardA.dispose();

      // (b) Step signal aborted before timer callback fires
      const stepAbort = new AbortController();
      const deliveryB = new TurnDelivery(server.kernel.turns, conv.id, false);
      const guardB = createInFlightKickoffGuard(
        { db: server.db, bus: server.bus },
        {
          convId: conv.id,
          ownerUserId: conv.ownerUserId,
          requestId: 'req-abort-step',
          delivery: deliveryB,
          isGroup: false,
          isHiddenTurn: false,
          signal: new AbortController().signal,
          getStepSignal: () => stepAbort.signal,
          isAgentAlive: () => true,
          isDemoLlmMode: () => false,
          getTargetUserPrompt: () => 'Read file',
        },
      );
      guardB.armForToolBatch([makeToolCall('box_read_files', 'tc-b', { paths: ['sample.ts'] })], 0);
      stepAbort.abort();
      vi.advanceTimersByTime(100);
      expect(deliveryB.inFlightKickoffSent).toBe(false);
      guardB.dispose();
    });

    it('skips emit when agent is deleted and catches FK / closed-DB races inside timer without throwing', () => {
      vi.useFakeTimers();
      vi.stubEnv('ROKBOT_PRE_TOOL_KICKOFF_GRACE_MS', '50');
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
      server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
      const conv = server.db.getAgentRecord('main')!;

      // (a) isAgentAlive returns false before timer fires
      let alive = true;
      const deliveryAlive = new TurnDelivery(server.kernel.turns, conv.id, false);
      const guardAlive = createInFlightKickoffGuard(
        { db: server.db, bus: server.bus },
        {
          convId: conv.id,
          ownerUserId: conv.ownerUserId,
          requestId: 'req-deleted-flag',
          delivery: deliveryAlive,
          isGroup: false,
          isHiddenTurn: false,
          isAgentAlive: () => alive,
          isDemoLlmMode: () => false,
          getTargetUserPrompt: () => 'Read file',
        },
      );
      guardAlive.armForToolBatch([makeToolCall('box_read_files', 'tc-c', { paths: ['sample.ts'] })], 0);
      alive = false;
      vi.advanceTimersByTime(100);
      expect(deliveryAlive.inFlightKickoffSent).toBe(false);
      guardAlive.dispose();

      // (b) FK constraint race inside appendTranscriptEntry during timer callback
      const deliveryFk = new TurnDelivery(server.kernel.turns, conv.id, false);
      const fkErr = Object.assign(new Error('FOREIGN KEY constraint failed'), {
        code: 'SQLITE_CONSTRAINT_FOREIGNKEY',
      });
      const appendSpy = vi.spyOn(server.db, 'appendTranscriptEntry').mockImplementationOnce(() => {
        throw fkErr;
      });
      const guardFk = createInFlightKickoffGuard(
        { db: server.db, bus: server.bus },
        {
          convId: conv.id,
          ownerUserId: conv.ownerUserId,
          requestId: 'req-fk-race',
          delivery: deliveryFk,
          isGroup: false,
          isHiddenTurn: false,
          isAgentAlive: () => true,
          isDemoLlmMode: () => false,
          getTargetUserPrompt: () => 'Read file',
        },
      );
      guardFk.armForToolBatch([makeToolCall('box_read_files', 'tc-d', { paths: ['sample.ts'] })], 0);
      expect(() => vi.advanceTimersByTime(100)).not.toThrow();
      expect(appendSpy).toHaveBeenCalledTimes(1);
      expect(deliveryFk.inFlightKickoffSent).toBe(false);
      guardFk.dispose();
    });
  });

  describe('3. Semantic tool step label preserves arguments & toolDetail', () => {
    it('buildKickoffStatusText includes web_fetch host, computer_window operation/detail, and box_read_files basename', () => {
      const webEn = buildKickoffStatusText({
        toolCalls: [makeToolCall('web_fetch', 'tc-1', { url: 'https://docs.example.com/guide' })],
        userPrompt: 'Summarize this webpage',
      });
      expect(webEn).toBe('Reading webpage · docs.example.com — one moment.');

      const webZh = buildKickoffStatusText({
        toolCalls: [makeToolCall('web_fetch', 'tc-2', { url: 'https://docs.example.com/guide' })],
        userPrompt: '帮我总结这个网页',
      });
      expect(webZh).toBe('我先帮你阅读网页 · docs.example.com，稍等。');

      const winApp = buildKickoffStatusText({
        toolCalls: [makeToolCall('computer_window', 'tc-3', { operation: 'launch_app', appName: 'Safari' })],
        userPrompt: '帮我打开 Safari',
      });
      expect(winApp).toBe('我先帮你打开应用 · Safari，稍等。');

      const winExec = buildKickoffStatusText({
        toolCalls: [makeToolCall('computer_window', 'tc-4', { operation: 'local_exec', command: 'git status' })],
        userPrompt: 'Check git status on my Mac',
      });
      expect(winExec).toBe('Remote checking repo status — one moment.');

      const readFiles = buildKickoffStatusText({
        toolCalls: [makeToolCall('box_read_files', 'tc-5', { paths: ['/repo/packages/host/src/server/app.ts'] })],
        userPrompt: '帮我看下 app.ts',
      });
      expect(readFiles).toBe('我先帮你读取文件 · app.ts，稍等。');
    });

    it('turn-tool-batch passes toolDetail and tc.arguments to formatSemanticToolStep for activeTool label', async () => {
      const { server, userId } = await bootTestServer();
      const conv = server.db.getAgentRecord('main')!;
      server.db.updateAgentFields(conv.id, { isRunning: true });

      const steerHandle = server.kernel.turnSteer.registerTurn(conv.id, 'Read sample.ts');
      const setActiveToolSpy = vi.spyOn(server.kernel.turnSteer, 'setActiveTool');

      const toolCalls: ToolCall[] = [
        makeToolCall('box_read_files', 'tc-batch-1', { paths: ['/workspace/sample.ts'] }),
        makeToolCall('computer_window', 'tc-batch-2', { operation: 'launch_app', appName: 'Safari' }),
      ];

      const turns = new TurnLifecycle();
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
              results: new ToolResultPublisher({
                db: server.db,
                bus: server.bus,
                boxManager: server.boxManager,
              }),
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
              requestId: 'req-w34-batch-label',
              isGroup: false,
              turn,
              stepSignal,
              turnState: new TurnStateHandle({ maxSteps: 8 }),
              steerHandle,
              turnTaskIntent: 'Read sample.ts',
              toolCallCount: toolCalls.length,
              messages: [{ role: 'user', content: 'Read sample.ts' }],
              toolCalls,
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
      server.kernel.turnSteer.unregisterTurn(conv.id, steerHandle);

      expect(setActiveToolSpy).toHaveBeenCalledTimes(2);
      const firstActiveCall = setActiveToolSpy.mock.calls[0]?.[2];
      expect(firstActiveCall?.detail).toBe('sample.ts');
      expect(firstActiveCall?.label).toBe('读取文件 · sample.ts');

      const secondActiveCall = setActiveToolSpy.mock.calls[1]?.[2];
      expect(secondActiveCall?.detail).toBe('Safari');
      expect(secondActiveCall?.label).toBe('打开应用 · Safari');
    });
  });
});
