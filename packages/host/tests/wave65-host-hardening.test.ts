import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolSpillStore } from '../src/kernel/engine/tool-spill.js';
import { controlGoal, scheduleGoalRound } from '../src/kernel/goal-rounds.js';
import { HostLocalWorkbenchProxy } from '../src/plugins/coding-workbench/local-http.js';
import { handlePluginRoutes } from '../src/plugins/routes.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';
import { SCHEMA_SQL } from '../src/storage/schema.js';
import { safeDecodeUriComponent } from '../src/util/http.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeTmpDir(prefix = 'rokbot-w65-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createMockOpenAi(
  handler: (
    body: Record<string, unknown>,
    callIndex: number,
    res: http.ServerResponse,
  ) => Promise<{
    text?: string;
    usage?: { prompt_tokens: number; completion_tokens: number };
  }> | {
    text?: string;
    usage?: { prompt_tokens: number; completion_tokens: number };
  },
) {
  let idx = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      void (async () => {
        const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const reply = await handler(parsed, idx++, res);
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (reply.text) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply.text } }] })}\n\n`);
        }
        if (reply.usage) {
          res.write(`data: ${JSON.stringify({ choices: [], usage: reply.usage })}\n\n`);
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      })();
    });
  });
  return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

async function bootServer(opts?: { mockUrl?: string }) {
  const dir = makeTmpDir('rokbot-w65-srv-');
  const wsDir = path.join(dir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  const server: HostServer = createHostServer({
    dataDir: dir,
    host: '127.0.0.1',
    port: 0,
    forceDemoLlm: !opts?.mockUrl,
    boxMode: 'host',
    hostBoxWorkspaceDir: wsDir,
    hostBoxGuiEnabled: false,
  });
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  server.db.saveMemoryConfig({ enabled: false, preCompactionFlush: false, autoDreamEnabled: false });
  if (opts?.mockUrl) {
    server.db.saveModelConfig({
      providers: [
        { id: 'prov-w65', name: 'Mock', apiFormat: 'openai', baseUrl: opts.mockUrl, apiKey: 'test-key' },
      ],
      profiles: [
        {
          id: 'prof-w65',
          name: 'Mock',
          providerId: 'prov-w65',
          model: 'mock-gpt',
          contextWindowTokens: 128_000,
        },
      ],
      defaultRoute: { profileId: 'prof-w65' },
    });
    server.router.reloadFromDb();
  }
  await server.start(false);
  cleanups.push(() => server.stop());
  const token = server.auth.pair(
    { deviceName: 'TestDev', platform: 'macos', clientDeviceId: 'dev-w65', password: 'password123' },
    server.url,
  ).token;
  return { dir, wsDir, server, admin, token };
}

describe('Wave 65 Host Hardening', () => {
  it('P0: upgrades legacy trays schema missing dismissed/category/resource_id without crashing', () => {
    const dir = makeTmpDir('rokbot-w65-legacy-trays-');
    const dbPath = path.join(dir, 'host.db');
    const raw = new Database(dbPath);
    // Create full schema first, then replace `trays` with legacy shape missing dismissed/category/resource_id
    raw.exec(SCHEMA_SQL);
    raw.exec('DROP TABLE trays');
    raw.exec(`
      CREATE TABLE trays (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        agent_id TEXT,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'info',
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX idx_trays_user_active ON trays(user_id, created_at_ms DESC);
      INSERT INTO trays (id, user_id, agent_id, title, body, kind, created_at_ms)
      VALUES ('tray-legacy-1', 'u-1', NULL, 'Legacy', 'Old row', 'info', 1700000000000);
    `);
    raw.close();

    const db = new HostDatabase(dir);
    cleanups.push(() => db.close());

    const cols = (db.db.prepare('PRAGMA table_info(trays)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['dismissed', 'category', 'resource_id', 'severity']));

    const row = db.db.prepare('SELECT id, dismissed, category FROM trays WHERE id = ?').get('tray-legacy-1') as {
      id: string;
      dismissed: number;
      category: string;
    };
    expect(row).toEqual({ id: 'tray-legacy-1', dismissed: 0, category: 'system' });

    const idxActiveCols = (
      db.db.prepare('PRAGMA index_info(idx_trays_user_active)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(idxActiveCols).toEqual(['user_id', 'dismissed', 'created_at_ms']);

    const idxResCols = (
      db.db.prepare('PRAGMA index_info(idx_trays_resource)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(idxResCols).toEqual(['user_id', 'category', 'resource_id']);
  });

  it('P1 #1a: RunRalphLoop honors AbortSignal pre-abort and mid-flight abort without extra rounds', async () => {
    let calls = 0;
    let releaseCall: (() => void) | null = null;
    const mock = await createMockOpenAi(async (_body, _idx, res) => {
      calls += 1;
      await new Promise<void>((resolve) => {
        releaseCall = resolve;
        res.once('close', resolve);
      });
      return {
        text: 'Step done',
        usage: { prompt_tokens: 20, completion_tokens: 5 },
      };
    });
    cleanups.push(mock.close);

    const { server, admin } = await bootServer({ mockUrl: mock.url });

    // Pre-aborted signal short-circuits immediately in kernel.runRalphLoop
    const preAc = new AbortController();
    preAc.abort(new Error('pre-aborted'));
    const preRes = await server.kernel.runRalphLoop({
      agentId: 'main',
      conversationAgentId: 'main',
      userId: admin.id,
      objective: 'Pre-aborted goal',
      maxRounds: 3,
      signal: preAc.signal,
    });
    expect(preRes.ok).toBe(false);
    expect(preRes.status).toBe('aborted');
    expect(calls).toBe(0);

    // Mid-flight abort on kernel.runRalphLoop aborts round 1 subagent and never starts round 2
    const midAc = new AbortController();
    const ralphPromise = server.kernel.runRalphLoop({
      agentId: 'main',
      conversationAgentId: 'main',
      userId: admin.id,
      objective: 'Mid-flight abort goal',
      maxRounds: 4,
      signal: midAc.signal,
    });
    for (let i = 0; i < 40 && calls < 1; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(calls).toBe(1);
    midAc.abort(new Error('cancelled by user'));
    releaseCall?.();

    const midRes = await ralphPromise;
    expect(midRes.ok).toBe(false);
    expect(midRes.status).toBe('aborted');
    expect(calls).toBe(1);

    // Also verify tools.execute propagates opts.signal into RunRalphLoop so worker aborts instead of continuing
    const toolAc = new AbortController();
    const toolPromise = server.kernel.tools.execute(
      'main',
      admin.id,
      'RunRalphLoop',
      { objective: 'Tool signal abort goal', maxRounds: 4 },
      { signal: toolAc.signal },
    );
    for (let i = 0; i < 40 && calls < 2; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(calls).toBe(2);
    toolAc.abort(new Error('tool aborted'));
    releaseCall?.();
    await expect(toolPromise).rejects.toThrow(/tool aborted/);
    await new Promise((r) => setTimeout(r, 80));
    expect(calls).toBe(2);
  });

  it('P1 #1b: agent_goals optimistic CAS prevents resurrecting cleared/paused/completed goals', async () => {
    const dir = makeTmpDir('rokbot-w65-goal-cas-');
    const db = new HostDatabase(dir);
    cleanups.push(() => db.close());
    const now = Date.now();
    db.insertUser({
      id: 'u-1',
      username: 'u1',
      displayName: 'User 1',
      role: 'admin',
      passwordHash: 'hash',
      avatarDataUrl: null,
      createdAtMs: now,
      updatedAtMs: now,
    });
    db.insertAgent({
      id: 'main',
      ownerUserId: 'u-1',
      name: 'Main',
      title: '',
      description: '',
      instructions: '',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 1,
      avatarShape: 'circle',
      avatarColor: 'blue',
      avatarStyle: 'orb',
      isActive: true,
      isRunning: false,
      isComposingMessage: false,
      hasUnread: false,
      unreadCount: 0,
      lastViewedAtMs: now,
      lastActivityAtMs: now,
      awaitingUserResponse: null,
      activeProgress: null,
      notificationsEnabled: true,
      notifyOnUpdatesEnabled: true,
      isHiddenFromSidebar: false,
      origin: 'user',
      isGroup: false,
      voice: {},
      createdAtMs: now,
      updatedAtMs: now,
    });

    const base = {
      agentId: 'main',
      objective: 'Ship v65',
      acceptanceCriteria: 'Green',
      status: 'active' as const,
      mode: 'ralph_fresh' as const,
      roundsCompleted: 0,
      maxRounds: 4,
      tokensUsed: 0,
      maxTokenBudget: null,
      consecutiveNoProgress: 0,
      consecutiveErrors: 0,
      lastProgressFingerprint: 'fp-0',
      lastHandoff: '',
      blockCode: null,
      blockReason: null,
      version: 1,
      updatedAtMs: Date.now(),
    };
    const v1 = db.upsertAgentGoal(base);
    expect(v1.version).toBe(1);

    // Stale expectedVersion fails
    expect(db.upsertAgentGoal({ ...v1, roundsCompleted: 1, version: 2, expectedVersion: 99 })).toBeNull();
    expect(db.getAgentGoal('main')?.version).toBe(1);

    // Clearing the goal + updating with old expectedVersion must NOT resurrect it
    db.clearAgentGoal('main');
    expect(db.upsertAgentGoal({ ...v1, roundsCompleted: 1, version: 2, expectedVersion: 1 })).toBeNull();
    expect(db.getAgentGoal('main')).toBeNull();

    // controlGoal fails cleanly on concurrent version change
    db.upsertAgentGoal(base);
    const conflictControl = controlGoal(
      {
        db: {
          ...db,
          getAgentGoal: () => ({ ...base, version: 1 }),
          upsertAgentGoal: (g: Parameters<HostDatabase['upsertAgentGoal']>[0]) => db.upsertAgentGoal({ ...g, expectedVersion: 99 }),
        } as unknown as HostDatabase,
        cancelScheduledGoalRound: () => {},
        scheduleGoalRound: () => {},
        syncActiveProgress: () => {},
      },
      'main',
      'pause',
    );
    expect(conflictControl.ok).toBe(false);

    // Concurrent ManageGoal pause / clear / complete during RunRalphLoop round
    for (const concurrentAction of ['pause', 'clear', 'complete'] as const) {
      let roundSeen = 0;
      const mock = await createMockOpenAi(async () => {
        roundSeen += 1;
        await server.kernel.tools.execute('main', admin.id, 'ManageGoal', { action: concurrentAction });
        return {
          text: 'Step 1 done.',
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        };
      });
      const { server, admin } = await bootServer({ mockUrl: mock.url });
      const res = await server.kernel.tools.execute('main', admin.id, 'RunRalphLoop', {
        objective: `Concurrent ${concurrentAction}`,
        maxRounds: 4,
      });
      await mock.close();
      expect(roundSeen).toBe(1);

      const finalGoal = server.db.getAgentGoal('main');
      if (concurrentAction === 'clear') {
        expect(finalGoal).toBeNull();
        expect(res.isError).toBe(true);
      } else if (concurrentAction === 'pause') {
        expect(finalGoal?.status).toBe('paused');
        expect(res.isError).toBe(true);
        expect((res.output as { status: string }).status).toBe('paused');
      } else {
        expect(finalGoal?.status).toBe('completed');
        expect(res.isError).toBeFalsy();
        expect((res.output as { status: string }).status).toBe('completed');
      }
    }
  });

  it('P1 #2: ToolSpillStore.readAsync bounds carry in grep mode across huge single lines while preserving lineIdx and parity', async () => {
    const dir = makeTmpDir('rokbot-w65-spill-');
    const store = new ToolSpillStore(dir);

    const hugeLine1 = 'A'.repeat(180_000) + 'TARGET_AFTER_180K' + 'B'.repeat(40_000);
    const spill = store.save('ag-spill', 'box_exec', `${hugeLine1}\nline2\nline3 TARGET_LINE_3\n`);

    const syncRes = store.read('ag-spill', spill.spillId, { grep: 'TARGET_' });
    const asyncRes = await store.readAsync('ag-spill', spill.spillId, { grep: 'TARGET_' });
    expect(asyncRes).toEqual(syncRes);
    expect(asyncRes.ok).toBe(true);
    expect(asyncRes.matchCount).toBe(2);
    expect(asyncRes.totalLines).toBe(4);
    expect(asyncRes.content).toContain('TARGET_AFTER_180K');
    expect(asyncRes.content).toContain('3: line3 TARGET_LINE_3');

    // No-match huge line should also complete accurately and count lines
    const noMatchSpill = store.save('ag-spill', 'box_exec', `${'Z'.repeat(220_000)}\ntail line\n`);
    const noMatchAsync = await store.readAsync('ag-spill', noMatchSpill.spillId, { grep: 'MISSING_NEEDLE' });
    expect(noMatchAsync).toEqual(store.read('ag-spill', noMatchSpill.spillId, { grep: 'MISSING_NEEDLE' }));
    expect(noMatchAsync.matchCount).toBe(0);
    expect(noMatchAsync.totalLines).toBe(3);
  });

  it('P2 #1: HostLocalWorkbenchProxy enforces SSE lifecycle/caps/backpressure and safeDecodeUriComponent returns 400', async () => {
    const dir = makeTmpDir('rokbot-w65-wb-');
    const proxy = new HostLocalWorkbenchProxy(dir, {
      maxSseClients: 2,
      maxSseBackpressureBytes: 2048,
    });
    const baseUrl = await proxy.start();
    cleanups.push(() => proxy.stop());

    expect(() => safeDecodeUriComponent('%E0%A4%A')).toThrow(/invalid URL encoding/);

    // Malformed percent-encoding returns 400 (not 500) in local-http.ts
    const badThreadRes = await fetch(`${baseUrl}/api/threads/%E0%A4%A/diff`);
    expect(badThreadRes.status).toBe(400);
    const badRouteRes = await fetch(`${baseUrl}/c/%E0%A4%A`);
    expect(badRouteRes.status).toBe(400);

    // Malformed percent-encoding returns 400 in plugins/routes.ts
    const dbDir = makeTmpDir('rokbot-w65-plg-db-');
    const db = new HostDatabase(dbDir);
    cleanups.push(() => db.close());
    await expect(
      handlePluginRoutes(
        { method: 'GET', headers: {} } as unknown as http.IncomingMessage,
        {} as unknown as http.ServerResponse,
        new URL('http://127.0.0.1/plugin-ui/%E0%A4%A'),
        null,
        { db, bus: {} as never, cuaRelay: {} as never },
      ),
    ).rejects.toMatchObject({ status: 400 });

    // SSE cap (maxSseClients = 2) and disconnect cleanup
    const openSse = () =>
      new Promise<{ req: http.ClientRequest; res: http.IncomingMessage }>((resolve, reject) => {
        const req = http.get(`${baseUrl}/api/events`, (res) => resolve({ req, res }));
        req.once('error', reject);
      });

    const c1 = await openSse();
    const c2 = await openSse();
    const c3 = await openSse();
    expect(c1.res.statusCode).toBe(200);
    expect(c2.res.statusCode).toBe(200);
    expect(c3.res.statusCode).toBe(429);
    c3.req.destroy();

    // Closing c1 frees a slot
    c1.req.destroy();
    await new Promise((r) => setTimeout(r, 40));
    const c4 = await openSse();
    expect(c4.res.statusCode).toBe(200);

    // Slow consumer exceeding maxSseBackpressureBytes gets dropped on broadcast
    const internalClients = (proxy as unknown as { sseClients: Map<http.ServerResponse, () => void> }).sseClients;
    expect(internalClients.size).toBe(2);
    const [firstClientRes] = [...internalClients.keys()];
    Object.defineProperty(firstClientRes!, 'writableLength', { value: 4096, configurable: true });
    const emitEvent = (proxy.service as unknown as { emitEvent: (e: unknown) => void }).emitEvent;
    emitEvent({ type: 'snapshot' });
    expect(internalClients.size).toBe(1);

    c2.req.destroy();
    c4.req.destroy();
  });

  it('P2 #2: team_tasks enforces dependency completion before claim and status/owner/version guards on complete/block', () => {
    const dir = makeTmpDir('rokbot-w65-tt-');
    const db = new HostDatabase(dir);
    cleanups.push(() => db.close());

    const taskA = db.createTeamTask({ conversationAgentId: 'main', title: 'Task A' });
    const taskB = db.createTeamTask({ conversationAgentId: 'main', title: 'Task B', dependsOn: [taskA.id] });
    const taskMissingDep = db.createTeamTask({
      conversationAgentId: 'main',
      title: 'Task Missing',
      dependsOn: ['tt-doesnotexist'],
    });

    // Cannot claim Task B while Task A is open
    const unmetOpen = db.claimTeamTask('main', taskB.id, 'worker-1');
    expect(unmetOpen.ok).toBe(false);
    expect(unmetOpen.error).toMatch(/unmet dependencies/i);

    // Cannot claim Task B while Task A is claimed
    expect(db.claimTeamTask('main', taskA.id, 'worker-1').ok).toBe(true);
    expect(db.claimTeamTask('main', taskB.id, 'worker-2').ok).toBe(false);

    // Cannot claim task with nonexistent dependency
    expect(db.claimTeamTask('main', taskMissingDep.id, 'worker-1').ok).toBe(false);

    // Complete Task A with wrong owner / wrong version fails; right owner + version succeeds
    expect(db.completeTeamTask('main', taskA.id, 'nope', { ownerId: 'worker-2' }).ok).toBe(false);
    expect(db.completeTeamTask('main', taskA.id, 'nope', { expectedVersion: 99 }).ok).toBe(false);
    const doneA = db.completeTeamTask('main', taskA.id, 'A finished', { ownerId: 'worker-1', expectedVersion: 2 });
    expect(doneA.ok).toBe(true);
    expect(doneA.task?.status).toBe('done');

    // Cannot complete or block an already-done task
    expect(db.completeTeamTask('main', taskA.id, 'overwrite').ok).toBe(false);
    expect(db.blockTeamTask('main', taskA.id, 'cannot block done').ok).toBe(false);

    // Now Task B can be claimed and then blocked
    const claimB = db.claimTeamTask('main', taskB.id, 'worker-2');
    expect(claimB.ok).toBe(true);
    const blockB = db.blockTeamTask('main', taskB.id, 'Blocked on env', { ownerId: 'worker-2', expectedVersion: 2 });
    expect(blockB.ok).toBe(true);
    expect(blockB.task?.status).toBe('blocked');

    // Cannot complete or re-block an already-blocked task
    expect(db.completeTeamTask('main', taskB.id, 'late').ok).toBe(false);
    expect(db.blockTeamTask('main', taskB.id, 'again').ok).toBe(false);
  });

  it('P2 #3 & P2 #4: resetAgentRuntime clears fsGuard and scheduled goal round timers, and /web/ awaits serveWebUi', async () => {
    const { server, token } = await bootServer();

    // P2 #3: fsGuard + scheduled goal timer cleanup on resetAgentRuntime (non-topicReset)
    server.kernel.fsGuard.observe('main', '/tmp/a.txt', { sha256: 'a'.repeat(64), size: 10 });
    expect(server.kernel.fsGuard.getObservation('main', '/tmp/a.txt')).toBeDefined();

    let fired = false;
    const timers = (server.kernel as unknown as { goalContinuationTimers: Map<string, ReturnType<typeof setTimeout>> })
      .goalContinuationTimers;
    server.db.upsertAgentGoal({
      agentId: 'main',
      objective: 'Timer test',
      acceptanceCriteria: '',
      status: 'active',
      mode: 'same_session',
      roundsCompleted: 0,
      maxRounds: 3,
      tokensUsed: 0,
      maxTokenBudget: null,
      consecutiveNoProgress: 0,
      consecutiveErrors: 0,
      lastProgressFingerprint: '',
      lastHandoff: '',
      blockCode: null,
      blockReason: null,
      version: 1,
      updatedAtMs: Date.now(),
    });
    scheduleGoalRound(
      {
        db: server.db,
        timers,
        pendingWorkLedger: { shuttingDown: false } as never,
        workingState: server.kernel.workingState,
        cancelScheduledGoalRound: (id) => {
          const t = timers.get(id);
          if (t) {
            clearTimeout(t);
            timers.delete(id);
          }
        },
        runHiddenTurn: async () => {
          fired = true;
        },
      },
      'main',
      'admin',
      1,
    );
    expect(timers.has('main')).toBe(true);

    // topicReset preserves fsGuard and goal timer
    server.kernel.resetAgentRuntime('main', { topicReset: true });
    expect(server.kernel.fsGuard.getObservation('main', '/tmp/a.txt')).toBeDefined();
    expect(timers.has('main')).toBe(true);

    // full reset clears both fsGuard and goal timer
    server.kernel.resetAgentRuntime('main');
    expect(server.kernel.fsGuard.getObservation('main', '/tmp/a.txt')).toBeUndefined();
    expect(timers.has('main')).toBe(false);
    await new Promise((r) => setTimeout(r, 150));
    expect(fired).toBe(false);

    // P2 #4: /web/ route awaits serveWebUi cleanly
    const webRes = await fetch(`${server.url}/web/nonexistent-w65.js`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect([200, 404]).toContain(webRes.status);
  });
});
