import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import {
  ToolSpillStore,
  analyzeLegacyToolBloat,
  buildSlimmedHistorySummary,
  findSafeSlimSplitSeq,
  formatCompactWorkerWakeupDetail,
} from '../src/kernel/engine/index.js';
import { HostServer } from '../src/server/app.js';

const cleanupPaths: string[] = [];
const servers: HostServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupPaths.push(dir);
  return dir;
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.stop().catch(() => undefined);
  }
  for (const p of cleanupPaths.splice(0)) {
    fs.rmSync(p, { recursive: true, force: true });
  }
});

describe('Context slimming helpers & worker wakeup capping', () => {
  it('analyzes legacy tool bloat, keeps tool pairs intact on split, and builds structured summary', () => {
    const entries: TolerantTranscriptEntry[] = [];
    let seq = 1;
    for (let t = 1; t <= 10; t++) {
      entries.push({
        kind: 'message',
        id: `u-${t}`,
        seq: seq++,
        role: 'user',
        content: `Task ${t}: inspect logs`,
        isStreaming: false,
        timestampMs: 1000 + seq,
      } as TolerantTranscriptEntry);
      if (t <= 4) {
        for (let k = 1; k <= 3; k++) {
          const cid = `call-${t}-${k}`;
          entries.push({
            kind: 'tool-call',
            id: `tc-${cid}`,
            toolCallId: cid,
            seq: seq++,
            name: 'box_exec',
            input: { command: `grep foo_${t}_${k} /var/log/app.log` },
            status: 'completed',
            timestampMs: 1000 + seq,
          } as unknown as TolerantTranscriptEntry);
          entries.push({
            kind: 'tool-result',
            id: `tr-${cid}`,
            toolCallId: cid,
            seq: seq++,
            output: 'X'.repeat(1200),
            isError: false,
            timestampMs: 1000 + seq,
          } as unknown as TolerantTranscriptEntry);
        }
      }
      entries.push({
        kind: 'send-message',
        id: `a-${t}`,
        seq: seq++,
        streaming: false,
        message: { type: 'text', content: `Done task ${t}` },
        timestampMs: 1000 + seq,
      } as TolerantTranscriptEntry);
    }

    const stats = analyzeLegacyToolBloat(entries);
    expect(stats.toolEntries).toBe(24);
    expect(stats.toolSharePercent).toBeGreaterThan(70);
    expect(stats.recommendSlim).toBe(true);

    const splitSeq = findSafeSlimSplitSeq(entries, 6);
    expect(splitSeq).toBeGreaterThan(0);

    // Ensure split never cuts inside a tool-call/tool-result pair
    const archivedIds = new Set(
      entries
        .filter((e) => (e.seq ?? 0) <= splitSeq && e.kind === 'tool-call')
        .map((e) => (e as { toolCallId?: string }).toolCallId),
    );
    const resultsAfterSplit = entries
      .filter((e) => (e.seq ?? 0) > splitSeq && e.kind === 'tool-result')
      .map((e) => (e as { toolCallId?: string }).toolCallId);
    for (const rid of resultsAfterSplit) {
      expect(archivedIds.has(rid)).toBe(false);
    }

    const archived = entries.filter((e) => (e.seq ?? 0) <= splitSeq);
    const built = buildSlimmedHistorySummary(archived, { priorSummary: 'Earlier summary' });
    expect(built.summary).toContain('Earlier summary');
    expect(built.summary).toContain('box_exec');
    expect(built.archivedToolEntries).toBeGreaterThan(0);
    expect(built.summary.length).toBeLessThanOrEqual(6_000);
  });

  it('caps large worker wakeup reports and spills full output to ToolSpillStore', () => {
    const spillDir = makeTempDir('rokbot-worker-spill-');
    const spillStore = new ToolSpillStore(spillDir);

    const small = formatCompactWorkerWakeupDetail({
      rawText: 'Short worker output',
      spillStore,
      convId: 'bot-1',
      subagentId: 'sub-1',
    });
    expect(small.spilled).toBe(false);
    expect(small.detail).toBe('Short worker output');

    const huge = 'HEAD_MARKER ' + 'A'.repeat(5_000) + ' TAIL_MARKER';
    const capped = formatCompactWorkerWakeupDetail({
      rawText: huge,
      spillStore,
      convId: 'bot-1',
      subagentId: 'sub-2',
      maxInlineChars: 1_500,
    });
    expect(capped.spilled).toBe(true);
    expect(capped.spillId).toBeTruthy();
    expect(capped.detail).toContain('HEAD_MARKER');
    expect(capped.detail).toContain('TAIL_MARKER');
    expect(capped.detail).toContain('ReadSpilledOutput');
    expect(capped.detail).toContain(capped.spillId!);
    expect(capped.detail.length).toBeLessThan(2_000);
  });
});

describe('AgentKernel multi-context, legacy slimming, worker compaction/reset & HTTP/RPC routes', () => {
  it('slims legacy tool bursts non-destructively, tracks workers, compacts/resets workers, and serves HTTP/RPC routes', async () => {
    const server = new HostServer({ dataDir: makeTempDir('rokbot-multi-ctx-'), host: '127.0.0.1', port: 0, forceDemo: true });
    servers.push(server);
    await server.start();
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const bot =
      server.db.listAllAgentRecords()[0] ??
      server.db.createAgent({ ownerUserId: admin.id, name: 'MultiCtx Bot' });
    const auth = {
      user: admin,
      sessionId: 'test-sess',
      deviceId: 'test-dev',
      via: 'session' as const,
      isLocal: true,
    };

    // Seed heavy legacy tool bursts followed by recent clean conversation
    for (let t = 1; t <= 12; t++) {
      server.db.appendTranscriptEntry(bot.id, {
        kind: 'message',
        id: `u-${t}`,
        role: 'user',
        content: `Check item ${t}`,
        isStreaming: false,
        timestampMs: Date.now() + t * 10,
      });
      if (t <= 6) {
        const cid = `tc-${t}`;
        server.db.appendTranscriptEntry(bot.id, {
          kind: 'tool-call',
          id: `call-${t}`,
          toolCallId: cid,
          name: 'box_exec',
          input: { command: `grep foo_${t} big.log` },
          status: 'completed',
          timestampMs: Date.now() + t * 10 + 1,
        } as never);
        server.db.appendTranscriptEntry(bot.id, {
          kind: 'tool-result',
          id: `res-${t}`,
          toolCallId: cid,
          output: 'R'.repeat(4_000),
          isError: false,
          timestampMs: Date.now() + t * 10 + 2,
        } as never);
      }
      server.db.appendTranscriptEntry(bot.id, {
        kind: 'send-message',
        id: `a-${t}`,
        streaming: false,
        message: { type: 'text', content: `Result for item ${t}` },
        timestampMs: Date.now() + t * 10 + 3,
      });
    }

    const beforeCtx = server.kernel.inspectContext(bot.id, false);
    expect(beforeCtx.legacyToolBloat.toolEntries).toBe(12);
    expect(beforeCtx.legacyToolBloat.recommendSlim).toBe(true);

    // Slim non-destructively via kernel
    const slimRes = await server.kernel.slimLegacyContext(bot.id, { keepRecentMessages: 6 });
    expect(slimRes.ok).toBe(true);
    expect(slimRes.slimmed).toBe(true);
    expect(slimRes.archivedToolEntries).toBeGreaterThan(0);
    expect(slimRes.tokensAfter).toBeLessThan(slimRes.tokensBefore);

    // Visual chat history stays completely intact (branched = 0)
    const visualAll = server.db.getActiveTranscriptAfterSeq(bot.id, 0, 200);
    expect(visualAll.some((e) => e.id === 'u-1')).toBe(true);
    expect(visualAll.some((e) => e.id === 'a-1')).toBe(true);
    // Archived tool summary record persisted in subagent_sessions
    const subsAfterSlim = server.db.listSubagentSessionsForConversation(bot.id, 10);
    expect(subsAfterSlim.some((s) => s.status === 'archived')).toBe(true);

    // Seed a heavy completed worker session
    const heavyMsgs = [
      { role: 'system', content: 'You are a worker.' },
      ...Array.from({ length: 12 }, (_, idx) => ({
        role: idx % 2 === 0 ? 'user' : 'assistant',
        content: `Worker turn ${idx} ` + 'W'.repeat(600),
      })),
    ];
    server.db.upsertSubagentSession({
      id: 'sub-heavy-1',
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      subagentType: 'generalPurpose',
      prompt: 'Refactor subsystem X',
      status: 'done',
      model: 'mock-worker-pro',
      messagesJson: JSON.stringify(heavyMsgs),
      result: 'Completed refactor',
      stepsCompleted: 6,
      tokensUsed: 2500,
      background: true,
      startedAtMs: Date.now() - 30_000,
      endedAtMs: Date.now() - 5_000,
    });

    // inspectContext exposes workers[]
    const withWorker = server.kernel.inspectContext(bot.id, false);
    const heavyRow = withWorker.workers.find((w) => w.subagentId === 'sub-heavy-1');
    expect(heavyRow).toBeTruthy();
    expect(heavyRow?.model).toBe('mock-worker-pro');
    expect(heavyRow?.stepsCompleted).toBe(6);

    // Compact worker via RPC
    const cmpRes = (await server.rpc.internalLocalApplicationRpc(
      'rokbot.context.worker.compact',
      { agentId: bot.id, subagentId: 'sub-heavy-1' },
      auth,
    )) as { ok: boolean; compacted: boolean; tokensAfter: number; tokensBefore: number };
    expect(cmpRes.ok).toBe(true);
    expect(cmpRes.compacted).toBe(true);
    expect(cmpRes.tokensAfter).toBeLessThan(cmpRes.tokensBefore);

    // Reset worker via RPC
    const resetRes = (await server.rpc.internalLocalApplicationRpc(
      'rokbot.context.worker.reset',
      { agentId: bot.id, subagentId: 'sub-heavy-1' },
      auth,
    )) as { ok: boolean; resetSubagentId: string; snapshot: { workers: Array<{ subagentId: string }> } };
    expect(resetRes.ok).toBe(true);
    expect(resetRes.resetSubagentId).toBe('sub-heavy-1');
    expect(resetRes.snapshot.workers.some((w) => w.subagentId === 'sub-heavy-1')).toBe(false);
    expect(server.db.getSubagentSession('sub-heavy-1')).toBeNull();
  });

  it('rejects compacting a currently running worker with 409', async () => {
    const server = new HostServer({ dataDir: makeTempDir('rokbot-worker-409-'), forceDemo: true });
    servers.push(server);
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const bot =
      server.db.listAllAgentRecords()[0] ??
      server.db.createAgent({ ownerUserId: admin.id, name: 'Bot' });

    server.db.upsertSubagentSession({
      id: 'sub-running-1',
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      subagentType: 'generalPurpose',
      prompt: 'Still running',
      status: 'running',
      messagesJson: JSON.stringify([{ role: 'user', content: 'working' }]),
      stepsCompleted: 1,
      tokensUsed: 100,
      background: true,
      startedAtMs: Date.now(),
    });

    await expect(server.kernel.compactWorkerContext(bot.id, 'sub-running-1')).rejects.toThrow(/running/i);
  });

  it('serves POST /local/context/:id/slim and worker compact/reset HTTP routes', async () => {
    const server = new HostServer({ dataDir: makeTempDir('rokbot-ctx-http-'), host: '127.0.0.1', port: 0, forceDemo: true });
    servers.push(server);
    await server.start();
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const session = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'Test' });
    const bot =
      server.db.listAllAgentRecords()[0] ??
      server.db.createAgent({ ownerUserId: admin.id, name: 'HTTP Bot' });

    const headers = {
      Authorization: `Bearer ${session.token}`,
      'Content-Type': 'application/json',
    };

    const slimHttp = await fetch(`${server.url}/local/context/${encodeURIComponent(bot.id)}/slim`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    expect(slimHttp.status).toBe(200);
    const slimBody = (await slimHttp.json()) as { ok: boolean; slimmed: boolean };
    expect(slimBody.ok).toBe(true);
    expect(slimBody.slimmed).toBe(false);

    server.db.upsertSubagentSession({
      id: 'sub-http-1',
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      subagentType: 'generalPurpose',
      prompt: 'HTTP worker',
      status: 'done',
      messagesJson: JSON.stringify([
        { role: 'system', content: 'sys' },
        ...Array.from({ length: 8 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: `msg ${i} ` + 'Z'.repeat(200) })),
      ]),
      stepsCompleted: 3,
      tokensUsed: 400,
      background: true,
      startedAtMs: Date.now() - 5000,
      endedAtMs: Date.now() - 1000,
    });

    const cmpHttp = await fetch(`${server.url}/local/context/${encodeURIComponent(bot.id)}/workers/sub-http-1/compact`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    expect(cmpHttp.status).toBe(200);
    expect(((await cmpHttp.json()) as { compacted: boolean }).compacted).toBe(true);

    const resetHttp = await fetch(`${server.url}/local/context/${encodeURIComponent(bot.id)}/workers/sub-http-1/reset`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    expect(resetHttp.status).toBe(200);
    expect(((await resetHttp.json()) as { ok: boolean }).ok).toBe(true);
  });

  it('exposes aggregate/workerPolicy/worker breakdown/usageTotals/workerItems, compacts all workers, supports compactScopedContext, and idle-compacts high-usage workers', async () => {
    const server = new HostServer({ dataDir: makeTempDir('rokbot-multi-v2-'), host: '127.0.0.1', port: 0, forceDemo: true });
    servers.push(server);
    await server.start();
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const session = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'Test' });
    const bot =
      server.db.listAllAgentRecords()[0] ??
      server.db.createAgent({ ownerUserId: admin.id, name: 'MultiV2 Bot' });

    const heavyMsgs = [
      { role: 'system', content: 'Worker system instructions.' },
      ...Array.from({ length: 12 }, (_, idx) => ({
        role: idx % 2 === 0 ? 'user' : 'assistant',
        content: `Heavy worker turn ${idx} ` + 'K'.repeat(900),
      })),
    ];
    server.db.upsertSubagentSession({
      id: 'sub-v2-1',
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      subagentType: 'generalPurpose',
      prompt: 'Inspect database metrics',
      status: 'done',
      model: 'mock-gpt',
      messagesJson: JSON.stringify(heavyMsgs),
      stepsCompleted: 4,
      tokensUsed: 90_000,
      background: true,
      startedAtMs: Date.now() - 20_000,
      endedAtMs: Date.now() - 2_000,
    });
    server.db.recordUsage({
      userId: admin.id,
      agentId: bot.id,
      subagentId: 'sub-v2-1',
      providerId: 'p1',
      profileId: 'prof1',
      model: 'mock-gpt',
      kind: 'subagent',
      input: 4000,
      output: 600,
      cacheRead: 1000,
      latencyMs: 900,
    });

    const headers = {
      Authorization: `Bearer ${session.token}`,
      'Content-Type': 'application/json',
    };

    const inspectRes = await fetch(
      `${server.url}/local/context/${encodeURIComponent(bot.id)}?includeItems=1&workerId=sub-v2-1`,
      { headers },
    );
    expect(inspectRes.status).toBe(200);
    const snap = (await inspectRes.json()) as {
      aggregate: { workerCount: number; maxWorkerUsagePercent: number; totalUsedTokens: number; overallHealth: string };
      compaction: { workerPolicy: { resumeThresholdPercent: number; stepThresholdPercent: number; idleCompactionEnabled: boolean; overflowRetryEnabled: boolean } };
      workers: Array<{ subagentId: string; breakdown?: Record<string, number>; usageTotals?: { totalTokens: number; requests: number } }>;
      selectedWorkerId?: string;
      workerItems?: Array<{ id: string; tokens: number }>;
    };
    expect(snap.aggregate.workerCount).toBe(1);
    expect(snap.aggregate.totalUsedTokens).toBeGreaterThan(0);
    expect(snap.compaction.workerPolicy).toEqual({
      resumeThresholdPercent: 70,
      stepThresholdPercent: 78,
      idleCompactionEnabled: true,
      overflowRetryEnabled: true,
    });
    expect(snap.selectedWorkerId).toBe('sub-v2-1');
    expect((snap.workerItems ?? []).length).toBeGreaterThan(0);
    const w = snap.workers.find((x) => x.subagentId === 'sub-v2-1');
    expect(w?.breakdown).toBeTruthy();
    expect(w?.usageTotals?.totalTokens).toBe(4600);
    expect(w?.usageTotals?.requests).toBe(1);

    // POST /local/context/:id/workers/compact (compact all non-running workers)
    const cmpAllRes = await fetch(`${server.url}/local/context/${encodeURIComponent(bot.id)}/workers/compact`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    expect(cmpAllRes.status).toBe(200);
    const cmpAllBody = (await cmpAllRes.json()) as { ok: boolean; compactedCount: number };
    expect(cmpAllBody.ok).toBe(true);
    expect(cmpAllBody.compactedCount).toBeGreaterThanOrEqual(1);

    // compactIdleWorkersForAgent compacts high-usage finished workers
    server.db.upsertSubagentSession({
      id: 'sub-idle-hi',
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      subagentType: 'generalPurpose',
      prompt: 'Idle heavy worker',
      status: 'done',
      model: 'mock-gpt',
      messagesJson: JSON.stringify(heavyMsgs),
      stepsCompleted: 5,
      tokensUsed: 100_000,
      background: true,
      startedAtMs: Date.now() - 40_000,
      endedAtMs: Date.now() - 10_000,
    });
    const idleCount = await (server.kernel as unknown as {
      compactIdleWorkersForAgent: (id: string, thresholdPercent?: number) => Promise<number>;
    }).compactIdleWorkersForAgent(bot.id, 1);
    expect(idleCount).toBeGreaterThanOrEqual(1);

    // compactScopedContext('all', { resetIdleWorkers: true }) clears finished workers
    const scopedAll = (await server.kernel.compactScopedContext(bot.id, 'all', {
      force: true,
      resetIdleWorkers: true,
    })) as { ok: boolean; scope: string; resetWorkers?: number };
    expect(scopedAll.ok).toBe(true);
    expect(scopedAll.scope).toBe('all');
    expect(server.db.getSubagentSession('sub-v2-1')).toBeNull();
  });
});
