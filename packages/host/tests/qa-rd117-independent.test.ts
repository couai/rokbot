/**
 * QA 独立盲写用例 — PR #593 (RD-117) fix/rd117-task-capsule
 * 编写依据：仅 git diff 7463ced..eda2c34 的 src 改动 + 基线代码。未阅读开发测试文件。
 * 类别：OLD = 老行为不变；NEW = 新行为生效。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActiveProgressSummarySchema } from '@rokbot/protocol';
import { IdleCompactionScheduler } from '../src/kernel/engine/index.js';
import { createIdleCompaction } from '../src/kernel/runtime-services.js';
import { syncActiveProgress } from '../src/kernel/live-progress.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const H = 60 * 60 * 1000;
const T0 = 1_700_000_000_000;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  delete process.env.ROKBOT_IDLE_COMPACTION_TTL_MS;
  vi.restoreAllMocks();
});

function makeSched(over: Record<string, unknown> = {}, cfg: Record<string, unknown> = {}) {
  const compacted: string[] = [];
  const sched = new IdleCompactionScheduler(
    {
      isRunning: () => false,
      getContextWindowTokens: () => 200_000,
      compactAgent: async (id: string) => {
        compacted.push(id);
        return true;
      },
      ...over,
    } as any,
    { idleMs: 60_000, minGrowthTokens: 1_000, capPercent: 90, failureCooldownMs: 60_000, ...cfg },
  );
  return { sched, compacted };
}

async function startTestHost(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true, keepaliveMs: 1000 });
  server.auth.setupFirstRun({ username: 'admin', displayName: 'Owner', password: 'admin-password-1' });
  await server.start(false);
  const login = server.auth.login(
    { deviceName: 'Mac', platform: 'desktop', clientDeviceId: `qa-rd117-${Date.now()}`, username: 'admin', password: 'admin-password-1' },
    server.url,
  );
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { server, token: login.token };
}

async function rpc(server: HostServer, token: string, method: string, args: Record<string, unknown>) {
  const res = await fetch(`${server.url}/api/${method}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  return (await res.json()) as any;
}

async function ageTasks(server: HostServer, agentId: string, ms: number) {
  server.db.db.prepare('UPDATE agent_tasks SET updated_at_ms = ? WHERE agent_id = ?').run(Date.now() - ms, agentId);
}

// ---------------------------------------------------------------------------
// A. IdleCompactionScheduler.shouldCompactAgent（纯单元，手写 handlers）
// ---------------------------------------------------------------------------
describe('A. scheduler shouldCompactAgent', () => {
  it('A1 [NEW] 配了阈值且 tokens>=阈值、idle>=TTL、未到 cap → 触发', () => {
    const { sched } = makeSched({ getSummaryThresholdTokens: () => 8_000 });
    sched.markActivity('a', 10_000, T0);
    expect(sched.shouldCompactAgent('a', { now: T0 + 2 * H })).toBe(true);
  });

  it('A2 [NEW] 配了阈值且 tokens>=阈值，但 idle<TTL → 不触发（阈值分支受 TTL 门控）', () => {
    const { sched } = makeSched({ getSummaryThresholdTokens: () => 8_000, getMinIdleMs: () => 65 * 60_000 });
    sched.markActivity('a', 10_000, T0);
    expect(sched.shouldCompactAgent('a', { now: T0 + 10 * 60_000 })).toBe(false);
    expect(sched.shouldCompactAgent('a', { now: T0 + 66 * 60_000 })).toBe(true);
  });

  it('A3 [NEW] 配了阈值但 tokens<阈值、pct<55 → 不触发', () => {
    const { sched } = makeSched({ getSummaryThresholdTokens: () => 8_000 });
    sched.markActivity('a', 7_999, T0);
    expect(sched.shouldCompactAgent('a', { now: T0 + 2 * H })).toBe(false);
  });

  it('A4 [OLD] window===null kill-switch：即使配了阈值且 tokens 超阈值 → 仍禁用', () => {
    const { sched } = makeSched({ getContextWindowTokens: () => null, getSummaryThresholdTokens: () => 8_000 });
    sched.markActivity('a', 10_000, T0);
    expect(sched.shouldCompactAgent('a', { now: T0 + 2 * H })).toBe(false);
  });

  it('A5 [OLD] pct>=capPercent 紧急压缩：配了阈值、idle<TTL → 仍触发，不受 TTL 门控', () => {
    const { sched } = makeSched({ getSummaryThresholdTokens: () => 8_000, getMinIdleMs: () => 65 * 60_000 });
    sched.markActivity('a', 180_000, T0); // 90% of 200k
    expect(sched.shouldCompactAgent('a', { now: T0 + 61_000 })).toBe(true);
  });

  it('A6 [OLD] 未配阈值：grewEnough && pct>=55 → TTL 门控触发（55% 老路径仍在）', () => {
    const { sched } = makeSched({ getSummaryThresholdTokens: () => null, getMinIdleMs: () => 65 * 60_000 });
    sched.markActivity('a', 110_000, T0); // 55%
    expect(sched.shouldCompactAgent('a', { now: T0 + 10 * 60_000 })).toBe(false);
    expect(sched.shouldCompactAgent('a', { now: T0 + 66 * 60_000 })).toBe(true);
  });

  it('A7 [OLD] 未配阈值、无 bloat、pct<55 → 不触发；不提供 getSummaryThresholdTokens handler（基线调用方）也一样', () => {
    const s1 = makeSched({ getSummaryThresholdTokens: () => null });
    s1.sched.markActivity('a', 50_000, T0);
    expect(s1.sched.shouldCompactAgent('a', { now: T0 + 2 * H })).toBe(false);
    const s2 = makeSched();
    s2.sched.markActivity('a', 50_000, T0);
    expect(s2.sched.shouldCompactAgent('a', { now: T0 + 2 * H })).toBe(false);
  });

  it('A8 [OLD] isRunning / 未到 idleMs → 不触发（与阈值无关）', () => {
    const r1 = makeSched({ getSummaryThresholdTokens: () => 8_000, isRunning: () => true });
    r1.sched.markActivity('a', 10_000, T0);
    expect(r1.sched.shouldCompactAgent('a', { now: T0 + 2 * H })).toBe(false);
    const r2 = makeSched({ getSummaryThresholdTokens: () => 8_000 });
    r2.sched.markActivity('a', 10_000, T0);
    expect(r2.sched.shouldCompactAgent('a', { now: T0 + 30_000 })).toBe(false);
  });

  it('A9 [OLD] tick 只压缩 shouldCompactAgent 为真的 agent，压缩后状态归零', async () => {
    const { sched, compacted } = makeSched({ getSummaryThresholdTokens: () => 8_000 });
    sched.markActivity('a', 10_000, T0);
    sched.markActivity('b', 1_000, T0);
    expect(await sched.tick(T0 + 2 * H)).toEqual(['a']);
    expect(compacted).toEqual(['a']);
    expect(sched.shouldCompactAgent('a', { now: T0 + 3 * H })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// B. createIdleCompaction（真实 HostServer db + 假 router/turns）
// ---------------------------------------------------------------------------
describe('B. createIdleCompaction wiring', () => {
  async function setup(candidate: Record<string, unknown>, ttlEnv?: string) {
    const { server, token } = await startTestHost('rokbot-qa-rd117-ic-');
    const created = await rpc(server, token, 'createAgent', { name: 'QA' });
    const agentId = created.agent?.id as string;
    if (ttlEnv) process.env.ROKBOT_IDLE_COMPACTION_TTL_MS = ttlEnv;
    else delete process.env.ROKBOT_IDLE_COMPACTION_TTL_MS;
    const compactIfNeeded = vi.fn(async () => ({ compacted: true }));
    const candidateObj = {
      contextWindowTokens: 200_000,
      contextMode: 'auto',
      provider: { apiFormat: '' },
      model: 'qa-model',
      ...candidate,
    };
    const sched = createIdleCompaction({
      db: server.db,
      router: { resolveCandidates: () => [candidateObj] } as any,
      turns: { busy: () => false } as any,
      toolSpills: server.kernel.toolSpills,
      observations: server.kernel.observations,
      memoryExtractor: server.kernel.memoryExtractor,
      compactIfNeeded: compactIfNeeded as any,
      invalidateSentPrefixState: () => {},
      compactIdleWorkersForAgent: async () => 0,
    } as any);
    // 自查补丁：每条走 TTL 覆盖的用例都先验 TTL 真生效，防 Number(env) 静默 NaN 回落（B6 原空过的根因）
    const ttlExpected = ttlEnv ? Math.max(1_000, Math.floor(Number(ttlEnv))) : 5 * 60_000;
    expect((sched as any).handlers.getMinIdleMs(agentId)).toBe(ttlExpected);
    return { server, agentId, sched, compactIfNeeded };
  }

  it('B1 [NEW] 配了阈值：阈值 handler 返回配置值，compactIfNeeded 收到该阈值', async () => {
    const { agentId, sched, compactIfNeeded } = await setup({ summaryThresholdTokens: 8_000 }, '1000');
    const h = (sched as any).handlers;
    expect(h.getSummaryThresholdTokens(agentId)).toBe(8_000);
    sched.markActivity(agentId, 10_000, T0);
    await sched.tick(T0 + 2_000);
    expect(compactIfNeeded).toHaveBeenCalledTimes(1);
    expect(compactIfNeeded.mock.calls[0][0].summaryThresholdTokens).toBe(8_000);
  });

  it('B2 [OLD] 未配阈值：compactIfNeeded 收到 floor(win*0.5) 老行为', async () => {
    const { agentId, sched, compactIfNeeded } = await setup({ contextWindowTokens: 20_000 }, '1000');
    const h = (sched as any).handlers;
    expect(h.getSummaryThresholdTokens(agentId)).toBeNull();
    sched.markActivity(agentId, 11_000, T0); // 55%
    await sched.tick(T0 + 2_000);
    expect(compactIfNeeded).toHaveBeenCalledTimes(1);
    expect(compactIfNeeded.mock.calls[0][0].summaryThresholdTokens).toBe(10_000);
  });

  it('B3 [OLD] contextMode=manual：阈值 handler 返回 null、窗口 null → 全链路禁用', async () => {
    const { agentId, sched, compactIfNeeded } = await setup({ contextMode: 'manual', summaryThresholdTokens: 8_000 }, '1000');
    const h = (sched as any).handlers;
    expect(h.getSummaryThresholdTokens(agentId)).toBeNull();
    expect(h.getContextWindowTokens(agentId)).toBeNull();
    sched.markActivity(agentId, 190_000, T0);
    expect(sched.shouldCompactAgent(agentId, { now: T0 + 2 * H })).toBe(false);
    await sched.tick(T0 + 2 * H);
    expect(compactIfNeeded).not.toHaveBeenCalled();
  });

  it('B4 [NEW] 配了阈值但 tokens 低于阈值 → 不调 compactIfNeeded', async () => {
    const { agentId, sched, compactIfNeeded } = await setup({ summaryThresholdTokens: 8_000 }, '1000');
    sched.markActivity(agentId, 7_999, T0);
    expect(sched.shouldCompactAgent(agentId, { now: T0 + 2_000 })).toBe(false);
    await sched.tick(T0 + 2_000);
    expect(compactIfNeeded).not.toHaveBeenCalled();
  });

  it('B5 [NEW] 阈值低于 55% 窗口：未到 55% 也能压缩（这正是任务单要的）', async () => {
    const { agentId, sched, compactIfNeeded } = await setup({ summaryThresholdTokens: 20_000 }, '1000'); // 10% of 200k
    sched.markActivity(agentId, 25_000, T0); // 12.5% < 55%
    await sched.tick(T0 + 2_000);
    expect(compactIfNeeded).toHaveBeenCalledTimes(1);
    expect(compactIfNeeded.mock.calls[0][0].estimatedTokens).toBe(25_000);
  });

  it('B6 [OLD] 紧急 cap 守卫在 TTL 覆盖下仍生效：pct>=90 且 idle<TTL → 仍触发', async () => {
    const { agentId, sched, compactIfNeeded } = await setup({ summaryThresholdTokens: 8_000 }, '3600000'); // TTL 60min（idleMs 被夹到 5min）
    // setup 内已断言 getMinIdleMs===3_600_000（TTL 真生效；Number('3600_000')===NaN 会静默回落 5min 导致空过）
    // 边界 1：低于 cap、高于阈值 → idle=5min < TTL 60min → 阈值分支被 TTL 挡住，不触发
    sched.markActivity(agentId, 20_000, T0);
    expect(sched.shouldCompactAgent(agentId, { now: T0 + 5 * 60_000 })).toBe(false);
    // 边界 2：pct>=90 → 刚过 idleMs、远未到 TTL，仍触发（capPercent 紧急守卫排在阈值分支之前）
    sched.markActivity(agentId, 190_000, T0);
    expect(sched.shouldCompactAgent(agentId, { now: T0 + 5 * 60_000 })).toBe(true);
    await sched.tick(T0 + 5 * 60_000);
    expect(compactIfNeeded).toHaveBeenCalledTimes(1);
  });

  it('B7 [OLD] getMinIdleMs：有 TTL 覆盖用覆盖值；无覆盖走默认 5 分钟', async () => {
    const a = await setup({ summaryThresholdTokens: 8_000 }, '1000');
    expect((a.sched as any).handlers.getMinIdleMs('x')).toBe(1_000);
    const b = await setup({ summaryThresholdTokens: 8_000 });
    expect((b.sched as any).handlers.getMinIdleMs('x')).toBe(5 * 60_000);
  });
});

// ---------------------------------------------------------------------------
// C. recomputeActiveProgress：done 只计 24h、doneTotal、canceled
// ---------------------------------------------------------------------------
describe('C. recomputeActiveProgress', () => {
  async function setup() {
    const host = await startTestHost('rokbot-qa-rd117-ap-');
    const created = await rpc(host.server, host.token, 'createAgent', { name: 'QA' });
    const agentId = created.agent.id as string;
    return { ...host, agentId };
  }

  it('C1 [NEW] 24h 内完成的任务计入 done，total = done + open，doneTotal 同步', async () => {
    const { server, agentId } = await setup();
    server.db.mutateAgentTask(agentId, { op: 'create', title: 't1', status: 'done' });
    server.db.mutateAgentTask(agentId, { op: 'create', title: 't2', status: 'done' });
    server.db.mutateAgentTask(agentId, { op: 'create', title: 't3', status: 'in_progress' });
    const ap = server.db.recomputeActiveProgress(agentId) as Record<string, unknown>;
    expect(ap.done).toBe(2);
    expect(ap.open).toBe(1);
    expect(ap.total).toBe(3);
    expect(ap.doneTotal).toBe(2);
  });

  it('C2 [NEW] 超过 24h 的 done 不计入 done/total，但计入 doneTotal', async () => {
    const { server, agentId } = await setup();
    server.db.mutateAgentTask(agentId, { op: 'create', title: 'old', status: 'done' });
    await ageTasks(server, agentId, 48 * H);
    server.db.mutateAgentTask(agentId, { op: 'create', title: 't3', status: 'in_progress' });
    const ap = server.db.recomputeActiveProgress(agentId) as Record<string, unknown>;
    expect(ap.done).toBe(0);
    expect(ap.open).toBe(1);
    expect(ap.total).toBe(1);
    expect(ap.doneTotal).toBe(1);
  });

  it('C3 [OLD] canceled 不进 done/open/total：只有 canceled 任务时 activeProgress 为 null', async () => {
    const { server, agentId } = await setup();
    server.db.mutateAgentTask(agentId, { op: 'create', title: 'c', status: 'canceled' });
    server.db.mutateAgentTask(agentId, { op: 'create', title: 'q', status: 'in_progress' });
    const ap = server.db.recomputeActiveProgress(agentId) as Record<string, unknown>;
    expect(ap.open).toBe(1);
    expect(ap.done).toBe(0);
    expect(ap.total).toBe(1);
    expect(ap.doneTotal).toBe(0);
    const only = await setup();
    only.server.db.mutateAgentTask(only.agentId, { op: 'create', title: 'c', status: 'canceled' });
    expect(only.server.db.recomputeActiveProgress(only.agentId)).toBeNull();
  });

  it('C4 [OLD] 没有任务时 activeProgress 为 null（胶囊不出现）', async () => {
    const { server, agentId } = await setup();
    expect(server.db.recomputeActiveProgress(agentId)).toBeNull();
  });

  it('C5 [OLD] 输出字段向后兼容：旧字段齐全，doneTotal 可被 protocol schema 解析（passthrough）', async () => {
    const { server, agentId } = await setup();
    server.db.mutateAgentTask(agentId, { op: 'create', title: 't', status: 'queued' });
    const ap = server.db.recomputeActiveProgress(agentId) as Record<string, unknown>;
    for (const k of ['done', 'total', 'open', 'blocked', 'kind']) expect(ap).toHaveProperty(k);
    expect(typeof ap.doneTotal).toBe('number');
    const parsed = ActiveProgressSummarySchema.parse(ap) as Record<string, unknown>;
    expect(parsed.doneTotal).toBe(0);
    expect(parsed.kind).toBe('tasks');
  });

  it('C6 [NEW] 仅有过期 done、无 open → 胶囊消失（activeProgress 为 null 或 kind 不为 tasks）', async () => {
    const { server, agentId } = await setup();
    server.db.mutateAgentTask(agentId, { op: 'create', title: 'old', status: 'done' });
    await ageTasks(server, agentId, 48 * H);
    const ap = server.db.recomputeActiveProgress(agentId) as Record<string, unknown> | null;
    if (ap) expect(ap.kind).not.toBe('tasks');
    else expect(ap).toBeNull();
  });

  it('C7 [OLD] done 布尔勾选（done=true）也算完成，与 status=done 等价', async () => {
    const { server, agentId } = await setup();
    server.db.mutateAgentTask(agentId, { op: 'create', title: 't', status: 'in_progress' });
    const rawId = (server.db.db.prepare('SELECT id FROM agent_tasks WHERE agent_id = ?').get(agentId) as { id: string }).id;
    server.db.mutateAgentTask(agentId, { op: 'update', id: rawId, done: true });
    const st = server.db.listAgentTasks(agentId)[0];
    expect(st.status === 'done' || st.done).toBe(true);
    server.db.mutateAgentTask(agentId, { op: 'create', title: 'still-open', status: 'in_progress' });
    const ap = server.db.recomputeActiveProgress(agentId) as Record<string, unknown>;
    expect(ap.doneTotal).toBe(1);
    expect(ap.done).toBe(1);
    expect(ap.open).toBe(1);
    expect(ap.total).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// D. syncActiveProgress 门控
// ---------------------------------------------------------------------------
describe('D. syncActiveProgress gating', () => {
  async function setup() {
    const host = await startTestHost('rokbot-qa-rd117-sp-');
    const created = await rpc(host.server, host.token, 'createAgent', { name: 'QA' });
    const agentId = created.agent.id as string;
    return { ...host, agentId };
  }
  const run = (s: HostServer, id: string) => syncActiveProgress(s.db, s.bus, s.kernel.planMode, id, { publish: false });

  it('D1 [NEW] activeProgress 为 null 且只有 done 任务 → 不重算，胶囊不出现', async () => {
    const { server, agentId } = await setup();
    server.db.mutateAgentTask(agentId, { op: 'create', title: 'd', status: 'done' });
    const spy = vi.spyOn(server.db, 'recomputeActiveProgress');
    const rec = run(server, agentId);
    expect(spy).not.toHaveBeenCalled();
    expect(rec?.activeProgress ?? null).toBeNull();
  });

  it('D2 [OLD] activeProgress 为 null 且有未完成任务 → 重算', async () => {
    const { server, agentId } = await setup();
    server.db.mutateAgentTask(agentId, { op: 'create', title: 'q', status: 'queued' });
    const spy = vi.spyOn(server.db, 'recomputeActiveProgress');
    run(server, agentId);
    expect(spy).toHaveBeenCalledWith(agentId);
  });

  it('D3 [OLD] activeProgress 已存在时，任务全部完成 → 仍重算（胶囊能被收掉）', async () => {
    const { server, agentId } = await setup();
    server.db.mutateAgentTask(agentId, { op: 'create', title: 'q', status: 'queued' });
    run(server, agentId);
    expect(server.db.getAgentRecord(agentId)?.activeProgress ?? null).not.toBeNull();
    server.db.db.prepare("UPDATE agent_tasks SET status = 'done', done = 1 WHERE agent_id = ?").run(agentId);
    const spy = vi.spyOn(server.db, 'recomputeActiveProgress');
    run(server, agentId);
    expect(spy).toHaveBeenCalledWith(agentId);
  });
});
