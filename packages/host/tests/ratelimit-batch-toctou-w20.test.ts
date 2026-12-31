import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostLocalBoxClient } from '../src/box/host-local-box.js';
import {
  TurnStateHandle,
  TurnVerificationTracker,
} from '../src/kernel/engine/index.js';
import type { ChatMessage, ToolCall } from '../src/kernel/providers/types.js';
import { ToolResultPublisher } from '../src/kernel/tool-results.js';
import { TurnDelivery } from '../src/kernel/turn-delivery.js';
import { TurnLifecycle } from '../src/kernel/turn-lifecycle.js';
import { createStepTools } from '../src/kernel/turn-step-tools.js';
import { createTurnToolBatch } from '../src/kernel/turn-tool-batch.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { RateLimiter } from '../src/util/rate-limit.js';

const tmpDirs: string[] = [];
const servers: HostServer[] = [];

function makeTempDir(prefix = 'rokbot-w20-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function bootHostServer() {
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

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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

describe('RateLimiter mixed windows, Host symlink batch serialization, and box_apply_edits TOCTOU (w20)', () => {
  it('RateLimiter preserves active 15-minute web-chpw buckets when 60s routes trigger prune()', () => {
    const limiter = new RateLimiter(10_000);
    const t0 = 1_700_000_000_000;
    const fifteenMinMs = 15 * 60_000;
    const oneMinMs = 60_000;

    // Exhaust a 15-minute web-chpw bucket at t0
    for (let i = 0; i < 5; i += 1) {
      expect(limiter.check('web-chpw:user-1', 5, fifteenMinMs, t0 + i).ok).toBe(true);
    }
    expect(limiter.peek('web-chpw:user-1', 5, fifteenMinMs, t0 + 100).ok).toBe(false);

    // 7 minutes later: a 60s route (connect-login) runs 600 ops, triggering prune()
    const tLater = t0 + 7 * 60_000;
    for (let i = 0; i < 600; i += 1) {
      limiter.check(`connect-login:ip-${i}`, 10, oneMinMs, tLater + i);
    }

    // Short-window bucket at t0 should be pruned after >5 min if stale, whereas web-chpw stays active!
    const peekChpw = limiter.peek('web-chpw:user-1', 5, fifteenMinMs, tLater + 1000);
    expect(peekChpw.ok).toBe(false);
    expect(peekChpw.remaining).toBe(0);

    // Even at 14 minutes, web-chpw bucket is still active
    expect(limiter.peek('web-chpw:user-1', 5, fifteenMinMs, t0 + 14 * 60_000).ok).toBe(false);

    // Once past 15 minutes, web-chpw expires and can be pruned cleanly
    const tExpired = t0 + 16 * 60_000;
    for (let i = 0; i < 512; i += 1) {
      limiter.record(`media-voice:req-${i}`, oneMinMs, tExpired + i);
    }
    expect(limiter.peek('web-chpw:user-1', 5, fifteenMinMs, tExpired + 1000).ok).toBe(true);
  });

  it('RateLimiter retains LRU eviction at maxBuckets with mixed windowMs', () => {
    const limiter = new RateLimiter(3);
    const t0 = 1_700_000_000_000;
    limiter.record('a', 15 * 60_000, t0);
    limiter.record('b', 60_000, t0 + 1);
    limiter.record('c', 60_000, t0 + 2);
    // Touch 'a' so 'b' becomes LRU
    limiter.record('a', 15 * 60_000, t0 + 3);
    limiter.record('d', 60_000, t0 + 4);

    expect(limiter.bucketCount).toBe(3);
    expect(limiter.peek('b', 1, 60_000, t0 + 5).ok).toBe(true); // evicted
    expect(limiter.peek('a', 1, 15 * 60_000, t0 + 5).ok).toBe(false); // retained
  });

  it('serializes concurrent file tool calls targeting a Host workspace symlink and its real directory', async () => {
    const { server, wsDir, userId } = await bootHostServer();
    const conv = server.db.getAgentRecord('main')!;
    server.db.updateAgentFields(conv.id, { isRunning: true });
    server.connectors.setBotToolPermissions('main', {
      connectors: { box: 'allow' },
      tools: { box_write_file: 'allow', box_edit_file: 'allow', box_read_file: 'allow' },
    });

    const realDir = path.join(wsDir, 'realdir');
    const linkDir = path.join(wsDir, 'linkdir');
    fs.mkdirSync(realDir, { recursive: true });
    fs.symlinkSync(realDir, linkDir, 'dir');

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
      { id: 'sym-0', name: 'box_write_file', arguments: { path: 'linkdir/a.txt', content: 'v1' } },
      { id: 'sym-1', name: 'box_edit_file', arguments: { path: 'realdir/a.txt', oldString: 'v1', newString: 'v2' } },
      { id: 'sym-2', name: 'box_read_file', arguments: { path: '/workspace/linkdir/a.txt' } },
    ];

    const turns = new TurnLifecycle();
    const messages: ChatMessage[] = [{ role: 'user', content: 'Symlink overlap test' }];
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
          requestId: 'req-w20-symlink',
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
            requestId: 'req-w20-symlink',
            isGroup: false,
            turn,
            stepSignal,
            turnState: new TurnStateHandle({ maxSteps: 8 }),
            steerHandle: null,
            turnTaskIntent: 'Symlink overlap test',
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
    expect(fs.readFileSync(path.join(realDir, 'a.txt'), 'utf8')).toBe('v2');
    const lastToolMsg = messages.at(-1);
    expect(lastToolMsg?.role).toBe('tool');
    expect(String(lastToolMsg?.content)).toContain('v2');
  });

  it('box_apply_edits rejects external creation of a staged new file with CONFLICT without deleting it', async () => {
    const { server, wsDir, userId } = await bootHostServer();
    const runner = server.kernel.tools;
    const fileA = path.join(wsDir, 'a.txt');
    const fileNew = path.join(wsDir, 'external-new.txt');
    fs.writeFileSync(fileA, 'original-a');

    const realFileA = fs.realpathSync(fileA);
    const origWrite = HostLocalBoxClient.prototype.writeFileChunk;
    vi.spyOn(HostLocalBoxClient.prototype, 'writeFileChunk').mockImplementation(async function (
      this: HostLocalBoxClient,
      args,
    ) {
      const res = await origWrite.call(this, args);
      if (args.path === realFileA || args.path === fileA) {
        // Simulate external creation of fileNew between fileA write and fileNew write
        fs.writeFileSync(fileNew, 'external-created-content');
      }
      return res;
    });

    const res = await runner.execute(
      'main',
      userId,
      'box_apply_edits',
      {
        edits: [
          { path: 'a.txt', content: 'updated-a' },
          { path: 'external-new.txt', content: 'agent-new-content' },
        ],
      },
      { requestId: 'req-w20-toctou-create' },
    );

    expect(res).toMatchObject({
      isError: true,
      output: {
        ok: false,
        code: 'CONFLICT',
        rolledBack: ['a.txt'],
        rollbackFailed: [],
      },
    });
    expect(fs.readFileSync(fileA, 'utf8')).toBe('original-a');
    expect(fs.existsSync(fileNew)).toBe(true);
    expect(fs.readFileSync(fileNew, 'utf8')).toBe('external-created-content');
    expect(server.db.listTurnFileSnapshotsForRequests('main', ['req-w20-toctou-create'])).toEqual([]);
  });

  it('box_apply_edits rejects same-size external modification between stageEdits and writeFile with CONFLICT and rolls back prior writes', async () => {
    const { server, wsDir, userId } = await bootHostServer();
    const runner = server.kernel.tools;
    const fileA = path.join(wsDir, 'a.txt');
    const fileB = path.join(wsDir, 'b.txt');
    fs.writeFileSync(fileA, 'alpha');
    fs.writeFileSync(fileB, '12345');

    const realFileA = fs.realpathSync(fileA);
    const origWrite = HostLocalBoxClient.prototype.writeFileChunk;
    vi.spyOn(HostLocalBoxClient.prototype, 'writeFileChunk').mockImplementation(async function (
      this: HostLocalBoxClient,
      args,
    ) {
      const res = await origWrite.call(this, args);
      if (args.path === realFileA || args.path === fileA) {
        // Same byte length (5 bytes) external overwrite during batch commit
        fs.writeFileSync(fileB, '99999');
      }
      return res;
    });

    const res = await runner.execute(
      'main',
      userId,
      'box_apply_edits',
      {
        edits: [
          { path: 'a.txt', content: 'beta' },
          { path: 'b.txt', oldString: '12345', newString: '67890' },
        ],
      },
      { requestId: 'req-w20-toctou-mod' },
    );

    expect(res).toMatchObject({
      isError: true,
      output: {
        ok: false,
        code: 'CONFLICT',
        rolledBack: ['a.txt'],
        rollbackFailed: [],
      },
    });
    expect(fs.readFileSync(fileA, 'utf8')).toBe('alpha');
    expect(fs.readFileSync(fileB, 'utf8')).toBe('99999');
    expect(server.db.listTurnFileSnapshotsForRequests('main', ['req-w20-toctou-mod'])).toEqual([]);
  });
});
