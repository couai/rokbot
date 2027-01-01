import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ActiveProgressSummarySchema,
  APNS_LIVE_ACTIVITY_MAX_BYTES,
  buildRunLiveActivitySnapshot,
  LiveActivitySnapshotSchema,
  WidgetDeckResponseSchema,
} from '@rokbot/protocol';
import {
  formatSemanticToolStep,
  formatUserFacingLiveStepDetail,
  summarizeTaskIntent,
  summarizeToolDetail,
} from '../src/kernel/engine/turn-steer.js';
import { buildWidgetDeck } from '../src/kernel/widget-deck.js';
import { buildApnsLiveActivityPayload } from '../src/notifications/live-activity.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanupItems: Array<{ server?: HostServer; dir?: string }> = [];

afterEach(async () => {
  while (cleanupItems.length > 0) {
    const item = cleanupItems.pop()!;
    if (item.server) await item.server.stop();
    if (item.dir) fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

async function startTestHost() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-unified-surfaces-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: true,
    keepaliveMs: 1000,
  });
  const user = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Owner',
    password: 'admin-password-1',
  });
  await server.start(false);
  const login = server.auth.login(
    {
      deviceName: 'Mac',
      platform: 'desktop',
      clientDeviceId: 'desktop-unified-1',
      username: 'admin',
      password: 'admin-password-1',
    },
    server.url,
  );
  cleanupItems.push({ server, dir });
  return { server, userId: user.id, role: user.role, token: login.token };
}

async function rpc(server: HostServer, token: string, method: string, args: Record<string, unknown>) {
  const res = await fetch(`${server.url}/api/${method}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(args),
  });
  const body = await res.json();
  return { status: res.status, body };
}

describe('Unified Task Capsule, Smart Widget, and Live Activity', () => {
  it('formats semantic tool steps in zh/en, unwraps bash -lc, handles computer_window ops, and never leaks raw IDs', () => {
    expect(formatSemanticToolStep('box_exec', 'pnpm test', 'zh')).toBe('运行测试 · pnpm test');
    expect(formatSemanticToolStep('box_exec', 'pnpm test', 'en')).toBe('Running tests · pnpm test');
    expect(formatSemanticToolStep('box_edit_file', '/workspace/src/app.ts', 'zh')).toBe('修改代码 · app.ts');
    expect(formatSemanticToolStep('SendVoiceNote', 'hello', 'zh')).toBe('合成语音 · hello');

    // Unwrap computer_window local_exec with bash -lc
    const detail = summarizeToolDetail('computer_window', {
      operation: 'local_exec',
      command: 'bash',
      args: ['-lc', 'ego-browser click --ref e1'],
    });
    expect(detail).toContain('ego-browser');
    const remoteBrowser = formatSemanticToolStep('computer_window', detail, 'zh', {
      operation: 'local_exec',
      command: 'bash',
      args: ['-lc', 'ego-browser click --ref e1'],
    });
    expect(remoteBrowser).toBe('在远程电脑操作浏览器采集页面');
    expect(remoteBrowser).not.toContain('computer_window');
    expect(remoteBrowser).not.toContain('bash');

    // Bare bash produces empty detail and never leaks `bash`
    expect(summarizeToolDetail('computer_window', { operation: 'local_exec', command: 'bash' })).toBe('');
    expect(formatSemanticToolStep('computer_window', 'bash', 'zh', { operation: 'local_exec', command: 'bash' })).toBe('在远程电脑执行命令');
    expect(formatSemanticToolStep('computer_window', '', 'zh', { operation: 'launch_app', appName: 'Safari' })).toBe('打开应用 · Safari');
    expect(formatSemanticToolStep('computer_window', '', 'zh', { operation: 'focus', title: 'Terminal' })).toBe('切换窗口 · Terminal');
    expect(formatSemanticToolStep('computer_window', '', 'zh', { operation: 'list' })).toBe('查看桌面窗口');
    expect(formatSemanticToolStep('computer_window', '', 'zh', { operation: 'clipboard_read' })).toBe('读写剪贴板');

    // Unknown snake_case tool never leaks raw ID
    expect(formatSemanticToolStep('some_future_internal_tool', '', 'zh')).toBe('执行操作');
    expect(formatSemanticToolStep('some_future_internal_tool', '', 'en')).toBe('Running action');

    const scrubbed = formatSemanticToolStep('box_exec', 'curl -H "Bearer secret-token-123"', 'zh');
    expect(scrubbed).not.toContain('secret-token-123');

    // Never emit generic "运行脚本" / "Running script" for python/node commands
    const pyStepZh = formatSemanticToolStep('box_exec', 'python3 scripts/analyze.py', 'zh');
    expect(pyStepZh).not.toContain('运行脚本');
    expect(pyStepZh).toContain('分析与处理数据');
    const pyStepEn = formatSemanticToolStep('box_exec', 'python3 scripts/analyze.py', 'en');
    expect(pyStepEn).not.toContain('Running script');

    // Natural-language task intent extractor strips polite lead-ins & skips chitchat/scaffolding
    expect(summarizeTaskIntent('请帮我排查安卓重复权限问题。')).toBe('排查安卓重复权限问题');
    expect(summarizeTaskIntent('你好')).toBe('');
    expect(summarizeTaskIntent('[Background command finished — status=completed]')).toBe('');
    expect(summarizeTaskIntent('bash -lc "ls -la"')).toBe('');
  });

  it('recomputes activeProgress with priority needs_you > workers > goal > plan > live_step > tasks > null', async () => {
    const { server, token } = await startTestHost();
    const { body: created } = await rpc(server, token, 'createAgent', { name: 'Atlas' });
    const agentId = (created as { agent: { id: string } }).agent.id;

    // 1. Idle bot has null activeProgress
    expect(server.db.recomputeActiveProgress(agentId)).toBeNull();

    // 2. Open checklist task -> kind: 'tasks'
    server.db.mutateAgentTask(agentId, { op: 'create', title: 'Audit logs', status: 'in_progress' });
    const tasksAp = server.db.recomputeActiveProgress(agentId) as Record<string, unknown>;
    expect(ActiveProgressSummarySchema.parse(tasksAp).kind).toBe('tasks');

    // 3. Working state metadata surfaces touchedFilesCount & lastVerificationPassed
    server.kernel.workingState.recordTouchedFile(agentId, 'src/a.ts');
    server.kernel.workingState.recordVerification(agentId, 'pnpm test', true, 'ok');
    const wsAp = server.db.recomputeActiveProgress(agentId) as Record<string, unknown>;
    expect(wsAp.touchedFilesCount).toBe(1);
    expect(wsAp.lastVerificationPassed).toBe(true);

    // 4. Plan planning -> still open task or plan; active goal beats plan
    server.kernel.planMode.enter(agentId, { title: 'Refactor auth', content: 'step 1' });
    server.db.upsertAgentGoal({
      agentId,
      objective: 'Ship v2',
      acceptanceCriteria: 'all green',
      status: 'active',
      mode: 'same_session',
      roundsCompleted: 2,
      maxRounds: 10,
      tokensUsed: 100,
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
    const goalAp = server.db.recomputeActiveProgress(agentId) as Record<string, unknown>;
    expect(goalAp.kind).toBe('goal');
    expect(goalAp.goalRound).toBe(2);
    expect(goalAp.goalMaxRounds).toBe(10);

    // 5. Background worker beats goal -> kind: 'workers', lane: 'worker' when main idle
    server.db.getLiveWorkersForAgent = (id) =>
      id === agentId
        ? [
            {
              kind: 'subagent',
              workId: 'sub-1',
              title: 'Index codebase',
              status: 'running',
              elapsedMs: 4200,
              toolCallCount: 3,
              lastActivity: 'Searching',
              stalled: false,
              model: 'gemini-2.5-pro',
            },
          ]
        : [];
    const workerAp = server.db.recomputeActiveProgress(agentId) as Record<string, unknown>;
    expect(workerAp.kind).toBe('workers');
    expect(workerAp.lane).toBe('worker');
    expect(workerAp.workerModel).toBe('gemini-2.5-pro');
    expect(Array.isArray(workerAp.workersPreview)).toBe(true);
    expect((workerAp.workersPreview as Array<{ id: string; model?: string; activity?: string }>)[0]?.id).toBe('sub-1');
    expect((workerAp.workersPreview as Array<{ id: string; model?: string }>)[0]?.model).toBe('gemini-2.5-pro');

    // 6. Plan awaiting approval beats workers -> kind: 'needs_you', phase: 'blocked'
    server.kernel.planMode.submit(agentId, { title: 'Refactor auth', content: 'ready' });
    const needsAp = server.db.recomputeActiveProgress(agentId) as Record<string, unknown>;
    expect(needsAp.kind).toBe('needs_you');
    expect(needsAp.phase).toBe('blocked');
    expect(needsAp.planStatus).toBe('awaiting_approval');

    // 7. Stale liveStep is stripped when !isRunning
    server.db.updateAgentFields(agentId, {
      isRunning: false,
      activeProgress: {
        ...needsAp,
        liveStep: { stepIndex: 3, toolName: 'box_exec', startedAtMs: Date.now() - 5000 },
      },
    });
    const summary = server.db.toAgentSummary(server.db.getAgentRecord(agentId)!, true);
    expect((summary.activeProgress as Record<string, unknown>)?.liveStep).toBeUndefined();
  });

  it('promotes plan awaiting_approval to attention and idle-main + worker bot to running in Widget Deck', async () => {
    const { server, userId, role, token } = await startTestHost();
    const { body: pCreated } = await rpc(server, token, 'createAgent', { name: 'Planner' });
    const { body: wCreated } = await rpc(server, token, 'createAgent', { name: 'Worker' });
    const plannerId = (pCreated as { agent: { id: string } }).agent.id;
    const workerId = (wCreated as { agent: { id: string } }).agent.id;

    server.kernel.planMode.submit(plannerId, { title: 'Deploy plan', content: 'details' });
    server.db.recomputeActiveProgress(plannerId);

    server.db.getLiveWorkersForAgent = (id) =>
      id === workerId
        ? [
            {
              kind: 'subagent',
              workId: 'sub-w',
              title: 'Run benchmark',
              status: 'running',
              elapsedMs: 1200,
              toolCallCount: 1,
              lastActivity: 'Benchmarking',
              stalled: false,
              model: 'claude-sonnet',
            },
          ]
        : [];
    server.db.recomputeActiveProgress(workerId);

    const deck = buildWidgetDeck(server.db, { userId, role, nowMs: Date.now() });
    const parsed = WidgetDeckResponseSchema.parse(deck);
    const plannerItem = parsed.items.find((i) => i.agentId === plannerId)!;
    const workerItem = parsed.items.find((i) => i.agentId === workerId)!;

    expect(plannerItem.tier).toBe('attention');
    expect(plannerItem.reasonLabelZh).toBe('计划待确认');
    expect(workerItem.tier).toBe('running');
    expect(workerItem.reasonLabelZh).toBe('后台 1 · 主聊可用');
    expect(workerItem.progress?.lane).toBe('worker');
    expect(workerItem.progress?.workerModel).toBe('claude-sonnet');
  });

  it('forwards lane, badgeLabel, workerModel, canSkipStep inside APNs 4KB payload', () => {
    const snap = buildRunLiveActivitySnapshot({
      agentId: 'atlas',
      agentName: 'Atlas',
      summary: '修改代码 · app.ts',
      phase: 'subagents',
      runningWorkers: 1,
      runningJobs: 1,
      lane: 'worker',
      workerModel: 'gemini-2.5-pro',
      canSkipStep: false,
      isRunning: false,
      startedAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_005_000,
    });
    const parsed = LiveActivitySnapshotSchema.parse(snap);
    expect(parsed.runningWorkers).toBe(2);
    expect(parsed.lane).toBe('worker');
    expect(parsed.badgeLabel).toBe('后台执行 · 主聊可用');
    expect(parsed.workerModel).toBe('gemini-2.5-pro');
    expect(parsed.canSkipStep).toBe(false);

    const payload = buildApnsLiveActivityPayload({ event: 'update', snapshot: parsed, nowSec: 1700000005 });
    const state = payload.aps['content-state'] as Record<string, unknown>;
    expect(state.lane).toBe('worker');
    expect(state.badgeLabel).toBe('后台执行 · 主聊可用');
    expect(state.workerModel).toBe('gemini-2.5-pro');
    expect(state.canSkipStep).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(payload), 'utf8')).toBeLessThanOrEqual(
      APNS_LIVE_ACTIVITY_MAX_BYTES,
    );

    // Stale 42/42 completed ratio and goal round counters must never appear in Live Activity
    const staleSnap = buildRunLiveActivitySnapshot({
      agentId: 'rokbot',
      agentName: 'RokBot',
      summary: '排查安卓重复权限',
      phase: 'tool',
      done: 42,
      total: 42,
      open: 0,
      goalRound: 3,
      goalMaxRounds: 10,
      isRunning: true,
      startedAtMs: 1_700_000_000_000,
    });
    expect(staleSnap.progress).toBeUndefined();
    expect(staleSnap.shortText).toBe('推进目标');
    expect(staleSnap.shortText).not.toContain('42/42');
    expect(staleSnap.shortText).not.toContain('3/10');
    expect(staleSnap.badgeLabel).toBe('推进目标');
  });

  it('exposes getSessionProjection, cancelActiveTool, stopBackgroundJob, resolvePlanMode, controlAgentGoal RPCs', async () => {
    const { server, token } = await startTestHost();
    const { body: created } = await rpc(server, token, 'createAgent', { name: 'OpsBot' });
    const agentId = (created as { agent: { id: string } }).agent.id;

    // Seed plan & goal
    server.kernel.planMode.submit(agentId, { title: 'Migration plan', content: 'alter tables' });
    server.db.upsertAgentGoal({
      agentId,
      objective: 'Zero downtime',
      acceptanceCriteria: 'ok',
      status: 'active',
      mode: 'same_session',
      roundsCompleted: 1,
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

    const projRes = await rpc(server, token, 'getSessionProjection', { agentId });
    expect(projRes.status).toBe(200);
    expect((projRes.body as { ok: boolean; projection: { plan: { status: string }; goal: { status: string } } }).projection.plan.status).toBe('awaiting_approval');
    expect((projRes.body as { projection: { goal: { status: string } } }).projection.goal.status).toBe('active');

    const skipRes = await rpc(server, token, 'cancelActiveTool', { agentId });
    expect(skipRes.status).toBe(200);
    expect((skipRes.body as { ok: boolean; cancelled: boolean }).ok).toBe(true);

    const stopJobRes = await rpc(server, token, 'stopBackgroundJob', { agentId, jobId: 'missing-job' });
    expect(stopJobRes.status).toBe(200);
    expect((stopJobRes.body as { ok: boolean }).ok).toBe(false);

    const stopSubRes = await rpc(server, token, 'stopSubagent', { agentId, subagentId: 'missing-sub' });
    expect(stopSubRes.status).toBe(200);
    expect((stopSubRes.body as { ok: boolean; stopped: boolean }).ok).toBe(true);
    expect((stopSubRes.body as { stopped: boolean }).stopped).toBe(false);

    const unauthStopSub = await fetch(`${server.url}/api/stopSubagent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId, subagentId: 'missing-sub' }),
    });
    expect(unauthStopSub.status).toBe(401);

    const pauseRes = await rpc(server, token, 'controlAgentGoal', { agentId, action: 'pause' });
    expect(pauseRes.status).toBe(200);
    expect((pauseRes.body as { goal: { status: string } }).goal.status).toBe('paused');

    const resumeRes = await rpc(server, token, 'controlAgentGoal', { agentId, action: 'resume' });
    expect(resumeRes.status).toBe(200);
    expect((resumeRes.body as { goal: { status: string } }).goal.status).toBe('active');

    const rejectRes = await rpc(server, token, 'resolvePlanMode', { agentId, decision: 'reject', feedback: 'add rollback' });
    expect(rejectRes.status).toBe(200);
    expect((rejectRes.body as { plan: { status: string } }).plan.status).toBe('rejected');

    // Unauthenticated call denied
    const unauth = await fetch(`${server.url}/api/getSessionProjection`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId }),
    });
    expect(unauth.status).toBe(401);
  });

  it('filters getSessionProjection activeSubagents and backgroundJobs to running entries only', async () => {
    const { server, token } = await startTestHost();
    const { body: created } = await rpc(server, token, 'createAgent', { name: 'FilterBot' });
    const agentId = (created as { agent: { id: string } }).agent.id;

    const now = Date.now();
    const registry = (server.kernel.subagents as unknown as { registry: Map<string, Record<string, unknown>> }).registry;
    registry.set('sub-running', {
      id: 'sub-running',
      parentAgentId: agentId,
      conversationAgentId: agentId,
      subagentType: 'general',
      prompt: 'Collect fresh logs from staging server',
      status: 'running',
      startedAtMs: now - 5_000,
      stepsCompleted: 2,
      background: true,
    });
    registry.set('sub-done', {
      id: 'sub-done',
      parentAgentId: agentId,
      conversationAgentId: agentId,
      subagentType: 'general',
      prompt: 'Old finished task',
      status: 'done',
      startedAtMs: now - 600_000,
      completedAtMs: now - 500_000,
      stepsCompleted: 5,
      background: true,
    });
    registry.set('sub-failed', {
      id: 'sub-failed',
      parentAgentId: agentId,
      conversationAgentId: agentId,
      subagentType: 'general',
      prompt: 'Old failed task',
      status: 'failed',
      startedAtMs: now - 400_000,
      stepsCompleted: 1,
      background: true,
    });

    const jobsMap = (server.kernel.backgroundJobs as unknown as { jobs: Map<string, { proc: Record<string, unknown>; snapshot: Record<string, unknown> }> }).jobs;
    jobsMap.set('job-running', {
      proc: {},
      snapshot: { jobId: 'job-running', agentId, command: 'pnpm build', status: 'running', exitCode: null, startedAtMs: now - 4_000, outputBytes: 0 },
    });
    jobsMap.set('job-done', {
      proc: {},
      snapshot: { jobId: 'job-done', agentId, command: 'echo old', status: 'completed', exitCode: 0, startedAtMs: now - 60_000, endedAtMs: now - 59_000, outputBytes: 4 },
    });

    const projRes = await rpc(server, token, 'getSessionProjection', { agentId });
    expect(projRes.status).toBe(200);
    const projection = (projRes.body as {
      ok: boolean;
      projection: {
        activeSubagents: Array<{ id: string; status: string; title?: string }>;
        backgroundJobs: Array<{ jobId: string; status: string; label?: string; waitingFor?: string }>;
      };
    }).projection;
    expect(projection.activeSubagents.map((s) => s.id)).toEqual(['sub-running']);
    expect(projection.activeSubagents[0]?.title).toBeTruthy();
    expect(projection.backgroundJobs.map((j) => j.jobId)).toEqual(['job-running']);
    expect(projection.backgroundJobs[0]?.label).toBe('编译构建');
    expect(projection.backgroundJobs[0]?.waitingFor).toBe('等待编译构建完成');
  });

  it('never leaks raw ssh/shell commands in formatSemanticToolStep, liveStep detail, or background job previews, and honors explicit intent', () => {
    const rawSsh = "ssh -o ConnectTimeout=8 mbp 'cd ~/workspace/rokbot && git status'";
    const sshLabelZh = formatSemanticToolStep('box_exec', rawSsh, 'zh', { command: rawSsh });
    const sshLabelEn = formatSemanticToolStep('box_exec', rawSsh, 'en', { command: rawSsh });
    expect(sshLabelZh).toBe('在远程主机操作代码库（MBP）');
    expect(sshLabelEn).toBe('Running Git on remote host (MBP)');
    expect(sshLabelZh).not.toContain('ssh ');
    expect(sshLabelZh).not.toContain('ConnectTimeout');

    const genericSsh = "ssh -o ConnectTimeout=8 mbp 'cd ~/workspace/rokbot && ls -la'";
    const genericLabelZh = formatSemanticToolStep('box_exec', genericSsh, 'zh', { command: genericSsh });
    expect(genericLabelZh).toBe('正在执行命令（MBP）');
    expect(genericLabelZh).not.toContain('ssh ');
    expect(genericLabelZh).not.toContain('~/workspace');

    const explicitIntent = formatSemanticToolStep('box_exec', rawSsh, 'zh', {
      command: rawSsh,
      intent: '检查 MBP 构建环境',
    });
    expect(explicitIntent).toBe('检查 MBP 构建环境');

    const sshWaitingZh = formatUserFacingLiveStepDetail('box_exec', { command: genericSsh }, genericSsh, genericLabelZh, 'zh');
    expect(sshWaitingZh).toBe('等待远程主机 MBP 返回');
    expect(sshWaitingZh).not.toContain('ssh');

    const ciWatchCmd = "ssh -o ConnectTimeout=8 mbp 'gh run watch 12345'";
    expect(formatSemanticToolStep('box_exec', ciWatchCmd, 'zh', { command: ciWatchCmd })).toBe('等待 CI（MBP）');
    expect(formatUserFacingLiveStepDetail('box_exec', { command: ciWatchCmd }, ciWatchCmd, '等待 CI（MBP）', 'zh')).toBe('等待 CI 检查结果');
  });
});
