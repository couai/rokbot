import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { applySkillReviewDecision } from '../src/server/r24-routes.js';
import { evaluateSkillAblation } from '../src/kernel/skill-eval.js';
import { createStepRequestTurnCache, prepareStepRequest } from '../src/kernel/turn-step-request.js';
import { ChatHistory } from '../src/kernel/chat-history.js';
import { PlanModeManager, WorkingStateProjector } from '../src/kernel/engine/index.js';
import { PromptAssembler } from '../src/kernel/prompt-assembler.js';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { uuid } from '../src/util/ids.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function bootServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w60-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: true,
    boxMode: 'host',
    hostBoxWorkspaceDir: path.join(dir, 'workspace'),
  });
  await server.start(false);
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const adminUser = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'admin-password-1',
  });
  const adminToken = server.auth.login(
    { deviceName: 'Adm', platform: 'desktop', clientDeviceId: 'adm-w60', username: 'admin', password: 'admin-password-1' },
    server.url,
  ).token;

  const bobUser = server.auth.createUser({
    username: 'bob',
    displayName: 'Bob',
    password: 'bob-password-1',
    role: 'member',
  });
  const bobToken = server.auth.login(
    { deviceName: 'Bob', platform: 'web', clientDeviceId: 'bob-w60', username: 'bob', password: 'bob-password-1' },
    server.url,
  ).token;

  const aliceUser = server.auth.createUser({
    username: 'alice',
    displayName: 'Alice',
    password: 'alice-password-1',
    role: 'member',
  });
  const aliceToken = server.auth.login(
    { deviceName: 'Alice', platform: 'web', clientDeviceId: 'alice-w60', username: 'alice', password: 'alice-password-1' },
    server.url,
  ).token;

  return { server, dir, adminUser, adminToken, bobUser, bobToken, aliceUser, aliceToken };
}

function makeAgent(
  server: HostServer,
  opts: { id: string; ownerUserId: string; name: string; instructions?: string },
) {
  const now = Date.now();
  server.db.insertAgent({
    id: opts.id,
    ownerUserId: opts.ownerUserId,
    name: opts.name,
    title: opts.name,
    description: opts.instructions ? 'companion bot' : 'desc',
    instructions: opts.instructions ?? '',
    role: 'assistant',
    avatarPath: null,
    avatarVersion: 1,
    avatarShape: 'circle',
    avatarColor: 'blue',
    avatarStyle: 'orb',
    isActive: false,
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
  return server.db.getAgentRecord(opts.id)!;
}

async function openSseCapture(url: string, token: string) {
  const ac = new AbortController();
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: ac.signal,
  });
  expect(res.status).toBe(200);
  const events: Array<{ channel: string; payload: unknown }> = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
          if (dataLine) {
            try {
              const parsed = JSON.parse(dataLine.slice(6)) as { channel?: string; payload?: unknown };
              if (parsed.channel) events.push({ channel: parsed.channel, payload: parsed.payload });
            } catch {
              // ignore ping/non-json
            }
          }
        }
      }
    } catch {
      // aborted
    }
  })();
  cleanups.push(async () => {
    ac.abort();
    await pump.catch(() => {});
  });
  return { events };
}

describe('Wave 60 Host Hardening', () => {
  it('P1 #1: enforces RBAC & ownership checks on GET /local/connectors/:id/oauth-app', async () => {
    const { server, adminToken, bobUser, bobToken, aliceToken } = await bootServer();

    // 1. Host-only catalog connector (mcp-git) -> member gets 403, admin gets 200
    const memHostOnlyRes = await fetch(`${server.url}/local/connectors/mcp-git/oauth-app`, {
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    expect(memHostOnlyRes.status).toBe(403);

    const admHostOnlyRes = await fetch(`${server.url}/local/connectors/mcp-git/oauth-app`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(admHostOnlyRes.status).toBe(200);

    // 2. Installed stdio host-only connector -> member gets 403
    server.connectors.installConnector({
      id: 'custom-stdio',
      name: 'Custom Stdio',
      kind: 'stdio',
      ownerUserId: null,
      sharedWithMembers: true,
    });
    const memStdioRes = await fetch(`${server.url}/local/connectors/custom-stdio/oauth-app`, {
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    expect(memStdioRes.status).toBe(403);

    // 3. Bob's private connector -> Alice (403) and Admin (403) blocked, Bob (200) allowed
    server.connectors.installConnector({
      id: 'bob-oauth',
      name: 'Bob OAuth',
      kind: 'oauth',
      ownerUserId: bobUser.id,
      sharedWithMembers: false,
    });
    const alicePrivateRes = await fetch(`${server.url}/local/connectors/bob-oauth/oauth-app`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    expect(alicePrivateRes.status).toBe(403);

    const adminPrivateRes = await fetch(`${server.url}/local/connectors/bob-oauth/oauth-app`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(adminPrivateRes.status).toBe(403);

    const bobOwnRes = await fetch(`${server.url}/local/connectors/bob-oauth/oauth-app`, {
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    expect(bobOwnRes.status).toBe(200);

    // 4. Admin unshared connector -> member gets 403, admin gets 200
    server.connectors.installConnector({
      id: 'admin-unshared',
      name: 'Admin Unshared',
      kind: 'mcp-http',
      url: 'https://mcp.example.org',
      ownerUserId: null,
      sharedWithMembers: false,
    });
    const memUnsharedRes = await fetch(`${server.url}/local/connectors/admin-unshared/oauth-app`, {
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    expect(memUnsharedRes.status).toBe(403);

    const admUnsharedRes = await fetch(`${server.url}/local/connectors/admin-unshared/oauth-app`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(admUnsharedRes.status).toBe(200);

    // 5. Shared non-host-only connector -> member gets 200
    const memCatalogRes = await fetch(`${server.url}/local/connectors/google-calendar/oauth-app`, {
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    expect(memCatalogRes.status).toBe(200);
  });

  it('P1 #2: excludes cross-tenant private connectors from GET /local/connectors/export', async () => {
    const { server, adminUser, adminToken, bobUser, bobToken } = await bootServer();

    server.connectors.installConnector({
      id: 'global-conn',
      name: 'Global',
      kind: 'mcp-http',
      url: 'https://global.example.org',
      ownerUserId: null,
      sharedWithMembers: true,
    });
    server.connectors.installConnector({
      id: 'admin-own-conn',
      name: 'Admin Own',
      kind: 'mcp-http',
      url: 'https://admin.example.org',
      ownerUserId: adminUser.id,
    });
    server.connectors.installConnector({
      id: 'bob-secret-conn',
      name: 'Bob Secret',
      kind: 'mcp-http',
      url: 'https://bob.example.org',
      ownerUserId: bobUser.id,
    });

    // Member cannot call /export (403)
    const memRes = await fetch(`${server.url}/local/connectors/export`, {
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    expect(memRes.status).toBe(403);

    // Admin /export includes global + admin's own, NEVER Bob's private connector
    const admRes = await fetch(`${server.url}/local/connectors/export`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(admRes.status).toBe(200);
    const pkg = (await admRes.json()) as {
      connectors: string[];
      connectorConfigs?: Array<{ id: string }>;
    };
    const exportedIds = (pkg.connectorConfigs ?? []).map((c) => c.id);
    expect(exportedIds).toContain('global-conn');
    expect(exportedIds).toContain('admin-own-conn');
    expect(exportedIds).not.toContain('bob-secret-conn');

    // Admin cannot export Bob's private connector by ID either
    const admOneRes = await fetch(`${server.url}/local/connectors/bob-secret-conn/export`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(admOneRes.status).toBe(403);

    // Internal explicit backup without caller still works
    const fullBackupIds = (server.connectors.exportPackage().connectorConfigs ?? []).map((c) => c.id);
    expect(fullBackupIds).toEqual(expect.arrayContaining(['global-conn', 'admin-own-conn', 'bob-secret-conn']));
  });

  it('P1 #3: resolves global skill eval agent cleanly without hardcoding main and scopes persistEvalResult SSE by skillRow', async () => {
    const { server, adminUser, adminToken, bobUser, bobToken, aliceToken } = await bootServer();
    const bobBot = makeAgent(server, { id: 'bob-bot-eval', ownerUserId: bobUser.id, name: 'BobEval' });
    const now = Date.now();

    // Remove default 'main' agent so admin only has a custom agent 'adm-custom'
    server.db.db.prepare('DELETE FROM agents WHERE id = ?').run('main');
    const admCustom = makeAgent(server, { id: 'adm-custom', ownerUserId: adminUser.id, name: 'AdmCustom' });

    // Unpublished global skill
    server.db.db
      .prepare(
        `INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, status, version, created_at_ms, updated_at_ms)
         VALUES ('sk-global-priv', NULL, 'GlobalPriv', 'Private global draft', '# Steps', ?, 0, 'draft', 1, ?, ?)`,
      )
      .run(adminUser.id, now, now);

    // Published global skill
    server.db.db
      .prepare(
        `INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, status, version, created_at_ms, updated_at_ms)
         VALUES ('sk-global-pub', NULL, 'GlobalPub', 'Public global draft', '# Steps', ?, 1, 'draft', 1, ?, ?)`,
      )
      .run(adminUser.id, now, now);

    // Bob's agent-scoped skill
    server.db.db
      .prepare(
        `INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, status, version, created_at_ms, updated_at_ms)
         VALUES ('sk-bob', ?, 'BobSkill', 'Bob draft', '# Steps', ?, 0, 'draft', 1, ?, ?)`,
      )
      .run(bobBot.id, bobUser.id, now, now);

    // 1. POST /local/skills/sk-global-priv/eval with explicit inaccessible bobBot -> rejected by assertAgentAccess (404)
    const badAgentEval = await fetch(`${server.url}/local/skills/sk-global-priv/eval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: bobBot.id }),
    });
    expect(badAgentEval.status).toBe(404);

    // 2. POST /local/skills/sk-global-priv/eval without agentId falls back to admin's accessible agent ('adm-custom'), NOT hardcoded 'main'
    const fallbackEvalRes = await fetch(`${server.url}/local/skills/sk-global-priv/eval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(fallbackEvalRes.status).toBe(200);
    const fallbackEvalJson = (await fallbackEvalRes.json()) as { ok: boolean; eval: { status: string } };
    expect(fallbackEvalJson.ok).toBe(true);
    expect(fallbackEvalJson.eval.status).toBe('completed');

    // 2b. POST /local/skills/sk-global-priv/eval when user has NO accessible agents fails cleanly with 400
    server.db.db.prepare('DELETE FROM agents WHERE id = ?').run(admCustom.id);
    const noAgentEvalRes = await fetch(`${server.url}/local/skills/sk-global-priv/eval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(noAgentEvalRes.status).toBe(400);
    // Re-create admCustom for step 3
    makeAgent(server, { id: 'adm-custom', ownerUserId: adminUser.id, name: 'AdmCustom' });

    // 3. SSE visibility scoping in evaluateSkillAblation:
    const adminSse = await openSseCapture(`${server.url}/events?channels=skills-review`, adminToken);
    const bobSse = await openSseCapture(`${server.url}/events?channels=skills-review`, bobToken);
    const aliceSse = await openSseCapture(`${server.url}/events?channels=skills-review`, aliceToken);

    const evalDeps = {
      db: server.db,
      bus: server.bus,
      prompts: server.kernel.prompts,
      router: server.router,
      tools: server.kernel.tools,
      connectors: server.connectors,
    };

    // 3a. Unpublished global skill -> adminOnly: true -> ONLY admin sees SSE
    await evaluateSkillAblation(evalDeps, {
      skillId: 'sk-global-priv',
      agentId: admCustom.id,
      userId: adminUser.id,
    });
    // 3b. Published global skill -> public: true -> admin, bob, alice all see SSE
    await evaluateSkillAblation(evalDeps, {
      skillId: 'sk-global-pub',
      agentId: admCustom.id,
      userId: adminUser.id,
    });
    // 3c. Bob's skill -> ownerUserId: bobUser.id, agentId: bobBot.id -> ONLY bob sees SSE
    await evaluateSkillAblation(evalDeps, {
      skillId: 'sk-bob',
      agentId: bobBot.id,
      userId: bobUser.id,
    });

    await new Promise((r) => setTimeout(r, 60));
    const skillIdsSeen = (evts: typeof adminSse.events) =>
      new Set(evts.map((e) => (e.payload as { skillId?: string }).skillId));

    expect(skillIdsSeen(adminSse.events)).toEqual(new Set(['sk-global-priv', 'sk-global-pub']));
    expect(skillIdsSeen(bobSse.events)).toEqual(new Set(['sk-global-pub', 'sk-bob']));
    expect(skillIdsSeen(aliceSse.events)).toEqual(new Set(['sk-global-pub']));
  });

  it('P1 #4: makes applySkillReviewDecision transactional and rejects duplicate/already-resolved decisions with 409', async () => {
    const { server, bobUser, bobToken } = await bootServer();
    const bobBot = makeAgent(server, { id: 'bob-bot-rev', ownerUserId: bobUser.id, name: 'BobRev' });

    const execRes = await server.kernel.tools.execute(
      bobBot.id,
      bobUser.id,
      'ProposeSkillUpdate',
      { skillName: 'tx-skill', content: '# TX Skill\nStep 1', reason: 'Test tx' },
      { conversationAgentId: bobBot.id },
    );
    const reviewId = String((execRes.output as { reviewId: string }).reviewId);

    // First approval succeeds
    const res1 = await fetch(`${server.url}/local/skills/reviews/${reviewId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    expect(res1.status).toBe(200);

    // Second approval or rejection must fail with 409 Conflict without creating duplicate skill
    const res2 = await fetch(`${server.url}/local/skills/reviews/${reviewId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    expect(res2.status).toBe(409);

    const res3 = await fetch(`${server.url}/local/skills/reviews/${reviewId}/reject`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    expect(res3.status).toBe(409);

    expect(() =>
      applySkillReviewDecision({ db: server.db, bus: server.bus }, reviewId, 'approved', bobUser.id, 'member'),
    ).toThrow(/already resolved/i);

    const matchingSkills = server.db.db
      .prepare('SELECT id FROM skills WHERE agent_id = ? AND name = ?')
      .all(bobBot.id, 'tx-skill') as Array<{ id: string }>;
    expect(matchingSkills).toHaveLength(1);
  });
});

describe('Wave 60 Host Hardening (Part 2: Tool Surface & Transactional Import)', () => {
  it('P1 #5: refreshes stepRequestTurnCache.toolSurface when agent_goals, planMode, liveWorkers, or liveBgJobs change mid-turn without breaking steady-state memoization', async () => {
    const { server, adminUser } = await bootServer();
    const companion = makeAgent(server, {
      id: 'companion-w60',
      ownerUserId: adminUser.id,
      name: 'Companion',
      instructions: 'You are a warm daily companion friend for chatting and emotional support.',
    });

    const planMode = new PlanModeManager(server.db);
    const workingState = new WorkingStateProjector(server.db);
    const prompts = new PromptAssembler(server.db);
    const boxManagerNoBox = {
      resolveBoxForAgent: () => ({ mode: 'none', kind: 'none' }),
    } as never;
    const history = new ChatHistory({
      db: server.db,
      router: server.router,
      boxManager: boxManagerNoBox,
      prompts,
      tools: server.kernel.tools,
      planMode,
      workingState,
      getSentPrefixState: () => null,
      resolvePromptBoxEnv: () => ({ boxMode: 'none' }) as never,
      turnAttachments: {} as never,
    });

    let liveWorkers: Array<{ workId: string; status: string }> = [];
    let liveBgJobs: Array<{ id: string; status: string }> = [];
    server.db.getLiveWorkersForAgent = () => liveWorkers as never;
    server.db.getLiveBackgroundJobsForAgent = () => liveBgJobs as never;

    const deps: Parameters<typeof prepareStepRequest>[0] = {
      db: server.db,
      router: server.router,
      tools: server.kernel.tools,
      history,
      lastObservedContext: new Map(),
      planRequestContext: async (_id, messages) => ({
        messages,
        rebuildReason: 'none',
        nextSentState: {
          messages,
          sourceHashes: ['h'],
          rebuiltTokens: 10,
          appends: 0,
          tools: [],
          model: 'rokbot-demo-1',
          providerId: 'prov-demo',
          scope: 'prov-demo\nrokbot-demo-1',
          atMs: Date.now(),
          compactionSeq: 0,
        },
      }),
    };

    const turnCache = createStepRequestTurnCache();
    const baseParams = {
      conversation: companion,
      speaker: companion,
      userId: adminUser.id,
      requestId: 'req-w60',
      messages: [{ role: 'user', content: 'hi' }] as ChatMessage[],
      sentState: null,
      routeSnapshot: server.router.snapshotRoute(companion.id),
      lastStepWasCuaVisual: false,
      stepSignal: new AbortController().signal,
      turnCache,
    };

    // Step 0: companion with no active goal/plan/workers/bgJobs -> heavy tools & controls absent
    const step0 = prepareStepRequest(deps, baseParams);
    expect(step0.offeredTools.map((t) => t.name)).not.toContain('ManageGoal');
    expect(step0.offeredTools.map((t) => t.name)).not.toContain('ManagePlan');
    expect(step0.offeredTools.map((t) => t.name)).not.toContain('CheckWorkerStatus');
    expect(step0.offeredTools.map((t) => t.name)).not.toContain('StopBackgroundJob');

    // Steady-state Step 1: exact same reference preserved for KV-prefix stability
    const step1 = prepareStepRequest(deps, baseParams);
    expect(step1.offeredTools).toBe(step0.offeredTools);

    // 1. agent_goals mutation -> SQLite trigger invalidates toolSurface automatically -> ManageGoal offered
    server.db.upsertAgentGoal({
      agentId: companion.id,
      objective: 'Test goal',
      acceptanceCriteria: 'Done',
      status: 'active',
      mode: 'same_session',
      roundsCompleted: 0,
      maxRounds: 8,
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
    const afterGoal = prepareStepRequest(deps, baseParams);
    expect(afterGoal.offeredTools).not.toBe(step1.offeredTools);
    expect(afterGoal.offeredTools.map((t) => t.name)).toContain('ManageGoal');

    // 2. planMode (agent_plans) mutation -> SQLite trigger invalidates toolSurface -> ManagePlan offered
    planMode.enter(companion.id, { title: 'Plan A', content: 'Step 1' });
    const afterPlan = prepareStepRequest(deps, baseParams);
    expect(afterPlan.offeredTools.map((t) => t.name)).toContain('ManagePlan');

    // 3. getLiveWorkersForAgent changes -> CheckWorkerStatus/MessageWorker/CancelWorker offered
    liveWorkers = [{ workId: 'w-1', status: 'running' }];
    const afterWorker = prepareStepRequest(deps, baseParams);
    expect(afterWorker.offeredTools.map((t) => t.name)).toEqual(
      expect.arrayContaining(['CheckWorkerStatus', 'MessageWorker', 'CancelWorker']),
    );

    // 4. getLiveBackgroundJobsForAgent changes -> StopBackgroundJob offered
    liveBgJobs = [{ id: 'bg-1', status: 'running' }];
    const afterBg = prepareStepRequest(deps, baseParams);
    expect(afterBg.offeredTools.map((t) => t.name)).toContain('StopBackgroundJob');
  });

  it('P1 #5 (turn-steps): mid-turn ManageGoal mutation updates offeredTools on subsequent step in runTurnSteps', async () => {
    const { server, adminUser } = await bootServer();
    server.db.setHostSettings(adminUser.id, 'admin', { localToolPermission: 'always' });
    const candidate = server.router.resolveCandidates('main')[0]!;

    const seenToolNamesPerStep: string[][] = [];
    let stepCall = 0;
    vi.spyOn(server.router, 'streamWithFallback').mockImplementation(async function* (_agentId, req) {
      seenToolNamesPerStep.push((req.tools ?? []).map((t) => t.name));
      stepCall += 1;
      if (stepCall === 1) {
        yield {
          candidate,
          event: {
            type: 'tool-call',
            call: { id: 'c1', name: 'ToolSearch', arguments: { names: ['ManageGoal'] } },
          },
        } as const;
      } else if (stepCall === 2) {
        yield {
          candidate,
          event: {
            type: 'tool-call',
            call: {
              id: 'c2',
              name: 'ManageGoal',
              arguments: { action: 'create', objective: 'Mid-turn goal' },
            },
          },
        } as const;
      } else if (stepCall === 3) {
        // Also simulate plan entering mid-turn before step 4
        server.kernel.planMode.enter('main', { title: 'Mid-turn plan', content: 'Verify' });
        yield {
          candidate,
          event: { type: 'tool-call', call: { id: 'c3', name: 'ListNotes', arguments: {} } },
        } as const;
      } else {
        yield { candidate, event: { type: 'text', delta: 'Completed.' } } as const;
      }
      yield { candidate, event: { type: 'done', stopReason: 'stop' } } as const;
    });

    server.kernel.sendPrompt({
      agentId: 'main',
      userId: adminUser.id,
      prompt: 'Activate goal and plan mid-turn',
      clientNonce: `w60-turn-${uuid()}`,
    });
    await server.kernel.drainAgent('main');

    expect(seenToolNamesPerStep).toHaveLength(4);
    expect(seenToolNamesPerStep[0]).not.toContain('ManageGoal');
    expect(seenToolNamesPerStep[0]).not.toContain('ManagePlan');
    expect(seenToolNamesPerStep[1]).toContain('ManageGoal');
    expect(seenToolNamesPerStep[3]).toContain('ManagePlan');
  });

  it('P2 #1: rolls back multi-connector importPackage atomically when a later item fails and defers SSE until commit', async () => {
    const { server, bobUser } = await bootServer();
    const publishedEvents: Array<{ channel: string; payload: unknown }> = [];
    const origPublish = server.bus.publish.bind(server.bus);
    vi.spyOn(server.bus, 'publish').mockImplementation((channel, payload, opts) => {
      if (channel === 'connectors') publishedEvents.push({ channel, payload });
      return origPublish(channel, payload, opts);
    });

    // Seed an existing connector owned by Bob so importing the same ID as host triggers 403 on item #2
    server.connectors.installConnector({
      id: 'existing-bob-conn',
      name: 'Existing Bob',
      kind: 'mcp-http',
      url: 'https://bob.example.org',
      ownerUserId: bobUser.id,
    });
    publishedEvents.length = 0;

    const failingPkg = {
      id: 'bundle-fail',
      name: 'Fail Bundle',
      version: '1.0.0',
      description: 'Should roll back completely',
      category: 'custom',
      connectors: ['new-good-conn', 'existing-bob-conn'],
      skills: [],
      permissions: [],
      hasUi: false,
      installed: true,
      enabled: true,
      connectorConfigs: [
        {
          id: 'new-good-conn',
          name: 'New Good Conn',
          kind: 'mcp-http',
          category: 'custom',
          url: 'https://good.example.org',
          enabled: true,
        },
        {
          id: 'existing-bob-conn',
          name: 'Conflicting Conn',
          kind: 'mcp-http',
          category: 'custom',
          url: 'https://conflict.example.org',
          enabled: true,
        },
      ],
    };

    expect(() => server.connectors.importPackage(failingPkg)).toThrow(/owned by another user/i);
    // Item #1 must have been rolled back from SQLite!
    expect(server.connectors.getConnector('new-good-conn')).toBeNull();
    // No connectors SSE events may have been emitted for the rolled-back item!
    expect(publishedEvents).toHaveLength(0);

    // Valid multi-connector import commits both atomically and emits events
    const validPkg = {
      ...failingPkg,
      id: 'bundle-ok',
      connectors: ['atomic-a', 'atomic-b'],
      connectorConfigs: [
        {
          id: 'atomic-a',
          name: 'Atomic A',
          kind: 'mcp-http',
          category: 'custom',
          url: 'https://a.example.org',
          enabled: true,
        },
        {
          id: 'atomic-b',
          name: 'Atomic B',
          kind: 'mcp-http',
          category: 'custom',
          url: 'https://b.example.org',
          enabled: true,
        },
      ],
    };

    const res = server.connectors.importPackage(validPkg);
    expect(res.ok).toBe(true);
    expect(res.imported.map((c) => c.id)).toEqual(['atomic-a', 'atomic-b']);
    expect(server.connectors.getConnector('atomic-a')).not.toBeNull();
    expect(server.connectors.getConnector('atomic-b')).not.toBeNull();
    expect(publishedEvents).toHaveLength(2);
  });
});
