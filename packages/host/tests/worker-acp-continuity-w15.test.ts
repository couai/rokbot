import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  boundAcpText,
  capAcpToolCalls,
  MAX_ACP_RESULT_TEXT_BYTES,
  MAX_ACP_THOUGHT_TEXT_BYTES,
  MAX_ACP_TOOL_CALLS,
} from '../src/kernel/acp/runner.js';
import * as atomicFs from '../src/kernel/engine/atomic-fs.js';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { PENDING_WORK_SCOPE, PendingWorkLedger } from '../src/kernel/turn-continuity.js';
import {
  BoundedTtlMap,
  DEFAULT_ACTIVITY_MAP_MAX_ENTRIES,
  DEFAULT_ACTIVITY_MAP_TTL_MS,
  VoiceActivity,
  WorkerActivity,
} from '../src/kernel/worker-activity.js';
import { WorkerDelegation } from '../src/kernel/worker-delegation.js';
import {
  sanitizeWorkerMessagesForResume,
  truncateWorkerMessagesForPersistence,
} from '../src/kernel/worker/lifecycle.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';

const tmpDirs: string[] = [];
const servers: HostServer[] = [];
const mockServers: Array<{ close: () => Promise<void> }> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(mockServers.splice(0).map((m) => m.close()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('PendingWorkLedger async coalesced mirror writes', () => {
  it('avoids synchronous atomicWriteJsonSync on flush/progress/heartbeat while keeping SQLite durable and coalescing mirror writes', async () => {
    const dir = makeTempDir('rokbot-w15-ledger-');
    const db = new HostDatabase(dir);
    const mirrorPath = path.join(dir, 'pending-work-handoff.json');
    const ledger = new PendingWorkLedger(db, 'boot-w15', { mirrorPath, mirrorDebounceMs: 40 });

    const syncSpy = vi.spyOn(atomicFs, 'atomicWriteJsonSync');
    const asyncSpy = vi.spyOn(atomicFs, 'publishJsonSnapshot');

    const turnKey = ledger.beginTurn('main', 'turn-1', 'analyze logs', 1_000);
    expect(syncSpy).not.toHaveBeenCalled();

    for (let i = 1; i <= 25; i++) {
      ledger.updateTurnProgress(turnKey, { lastActivity: `box_read_file #${i}`, toolCallCount: i }, 1_000 + i);
    }
    ledger.armSubagent('main', 'sub-1', { title: 'worker task', prompt: 'scan files' }, 1_100);
    for (let i = 1; i <= 25; i++) {
      ledger.updateSubagentProgress('main', 'sub-1', { lastActivity: `grep #${i}`, toolCallCount: i }, 1_100 + i);
    }
    for (let i = 1; i <= 10; i++) {
      ledger.heartbeat(1_200 + i);
    }

    // Never blocked the event loop with synchronous atomicWriteJsonSync.
    expect(syncSpy).not.toHaveBeenCalled();

    // SQLite remains immediately durable on lifecycle transitions.
    const midSql = db.getJsonScope<{ pending: Array<{ workId: string; toolCallCount?: number }> }>(
      PENDING_WORK_SCOPE,
      { pending: [] },
    );
    expect(midSql.pending.map((p) => p.workId).sort()).toEqual(['sub-1', 'turn-1']);

    ledger.disarmSubagent('main', 'sub-1');
    ledger.endTurn(turnKey);
    expect(syncSpy).not.toHaveBeenCalled();

    await ledger.drainMirror();
    expect(asyncSpy.mock.calls.length).toBeLessThan(10);

    const diskMirror = JSON.parse(fs.readFileSync(mirrorPath, 'utf8')) as {
      heartbeatAtMs?: number;
      pending: unknown[];
    };
    expect(diskMirror.pending).toEqual([]);
    expect(diskMirror.heartbeatAtMs).toBe(1_210);

    // Debounced heartbeat does not write synchronously, drains cleanly, and flushMirrorSync works explicitly.
    ledger.heartbeat(9_999);
    expect(syncSpy).not.toHaveBeenCalled();
    await ledger.drainMirror();
    expect((JSON.parse(fs.readFileSync(mirrorPath, 'utf8')) as { heartbeatAtMs?: number }).heartbeatAtMs).toBe(9_999);

    ledger.heartbeat(10_500);
    ledger.flushMirrorSync();
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect((JSON.parse(fs.readFileSync(mirrorPath, 'utf8')) as { heartbeatAtMs?: number }).heartbeatAtMs).toBe(10_500);

    db.close();
  });
});

describe('AcpKernelRunner bounded accumulation & SQLite payload caps', () => {
  it('bounds UTF-8 text preserving recent tail with prefix marker and caps toolCalls ring', () => {
    const emojiChunk = '🚀'.repeat(400); // 1600 bytes UTF-8
    const oversized = `OLD_HEAD_${'A'.repeat(10_000)}_TAIL_🎉_${emojiChunk}_END_MARKER`;
    const bounded = boundAcpText(oversized, 2_048);
    expect(Buffer.byteLength(bounded, 'utf8')).toBeLessThanOrEqual(2_048);
    expect(bounded).toContain('[...earlier ACP output truncated...]');
    expect(bounded).toContain('END_MARKER');
    expect(bounded).not.toContain('OLD_HEAD_');
    expect(bounded).not.toContain('\uFFFD');

    const manyTools = Array.from({ length: 530 }, (_, i) => ({
      toolCallId: `tc-${i}`,
      name: 'bash',
      status: 'completed',
    }));
    const cappedTools = capAcpToolCalls(manyTools, MAX_ACP_TOOL_CALLS);
    expect(cappedTools).toHaveLength(MAX_ACP_TOOL_CALLS);
    expect(cappedTools[0]!.toolCallId).toBe('tc-30');
    expect(cappedTools.at(-1)!.toolCallId).toBe('tc-529');
  });

  it('caps streaming resultText, thoughtText, and toolCalls in memory and persisted acp_runs SQLite rows', async () => {
    const dir = makeTempDir('rokbot-w15-acp-');
    const scriptPath = path.join(dir, 'heavy-acp-agent.mjs');
    fs.writeFileSync(
      scriptPath,
      `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  const s = line.trim();
  if (!s) return;
  const msg = JSON.parse(s);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'HeavyMock', version: '1.0.0' }, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-heavy-1' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    const chunk = 'R'.repeat(64 * 1024);
    for (let i = 0; i < 40; i++) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: (i === 0 ? 'HEAD_RESULT ' : '') + chunk } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: (i === 0 ? 'HEAD_THOUGHT ' : '') + chunk } } } });
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FINAL_RESULT_TAIL' } } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'FINAL_THOUGHT_TAIL' } } } });
    for (let i = 0; i < 525; i++) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-' + i, name: 'read_file', title: 'Read #' + i, kind: 'read', status: 'in_progress' } } });
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-524', status: 'completed' } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    );

    const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
    servers.push(server);
    await server.start(false);
    const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    const runner = server.kernel.acpRunner;
    runner.registry.upsertProfile('heavy-mock', {
      name: 'Heavy Mock',
      command: process.execPath,
      args: [scriptPath],
      sandbox: 'none',
      accessScope: 'admin',
      enabled: true,
      injectRokbotMcp: false,
      idleTtlMs: 0,
    });

    const res = await runner.run({
      agentId: 'main',
      conversationAgentId: 'main',
      userId: admin.id,
      profileId: 'heavy-mock',
      prompt: 'go',
    });

    expect(res.status).toBe('completed');
    expect(Buffer.byteLength(res.resultText, 'utf8')).toBeLessThanOrEqual(MAX_ACP_RESULT_TEXT_BYTES);
    expect(res.resultText).toContain('[...earlier ACP output truncated...]');
    expect(res.resultText).toContain('FINAL_RESULT_TAIL');
    expect(res.resultText).not.toContain('HEAD_RESULT');

    expect(Buffer.byteLength(res.thoughtText, 'utf8')).toBeLessThanOrEqual(MAX_ACP_THOUGHT_TEXT_BYTES);
    expect(res.thoughtText).toContain('[...earlier ACP output truncated...]');
    expect(res.thoughtText).toContain('FINAL_THOUGHT_TAIL');
    expect(res.thoughtText).not.toContain('HEAD_THOUGHT');

    expect(res.toolCalls).toHaveLength(MAX_ACP_TOOL_CALLS);
    expect(res.toolCalls[0]!.toolCallId).toBe('tc-25');
    expect(res.toolCalls.at(-1)!.toolCallId).toBe('tc-524');
    expect(res.toolCalls.at(-1)!.status).toBe('completed');

    // Verify persisted SQLite row matches bounded limits too.
    const persisted = runner.status({ runId: res.id, agentId: 'main', userId: admin.id }).run!;
    expect(Buffer.byteLength(persisted.resultText, 'utf8')).toBeLessThanOrEqual(MAX_ACP_RESULT_TEXT_BYTES);
    expect(Buffer.byteLength(persisted.thoughtText, 'utf8')).toBeLessThanOrEqual(MAX_ACP_THOUGHT_TEXT_BYTES);
    expect(persisted.toolCalls).toHaveLength(MAX_ACP_TOOL_CALLS);
    expect(persisted.toolCalls[0]!.toolCallId).toBe('tc-25');
  });
});

describe('Dangling toolCalls / orphan tool messages on worker truncation & resume', () => {
  it('advances past leading orphan tool messages and strips unpaired non-trailing toolCalls in truncateWorkerMessagesForPersistence', () => {
    const sys: ChatMessage = { role: 'system', content: 'sys' };
    const msgs: ChatMessage[] = [
      sys,
      { role: 'user', content: 'u0' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'c1', name: 'box_read_file', arguments: { path: 'a' } },
          { id: 'c2', name: 'box_read_file', arguments: { path: 'b' } },
        ],
      },
      { role: 'tool', toolCallId: 'c1', name: 'box_read_file', content: 'ok1' },
      { role: 'tool', toolCallId: 'c2', name: 'box_read_file', content: 'ok2' },
      { role: 'user', content: 'u1' },
      {
        role: 'assistant',
        content: 'mid',
        toolCalls: [
          { id: 'c3', name: 'box_read_file', arguments: { path: 'c' } },
          { id: 'c4', name: 'box_read_file', arguments: { path: 'd' } },
        ],
      },
      { role: 'tool', toolCallId: 'c3', name: 'box_read_file', content: 'ok3' },
      // c4 missing before u2!
      { role: 'user', content: 'u2' },
      {
        role: 'assistant',
        content: 'trailing aborted',
        toolCalls: [{ id: 'c5', name: 'box_exec', arguments: { command: 'ls' } }],
      },
    ];

    // maxMessages = 8 -> tailBudget = 7 -> slice(-7) starts at tool(c1), tool(c2), u1...
    const truncated = truncateWorkerMessagesForPersistence(msgs, 8);
    expect(truncated[0]).toEqual(sys);
    // Leading orphan tool(c1), tool(c2) skipped -> starts at u1!
    expect(truncated[1]).toEqual({ role: 'user', content: 'u1' });
    // Non-trailing assistant mid has c4 stripped (kept only c3 which has a matching tool result).
    const midAssistant = truncated[2] as Extract<ChatMessage, { role: 'assistant' }>;
    expect(midAssistant.toolCalls?.map((tc) => tc.id)).toEqual(['c3']);
    expect(truncated[3]).toMatchObject({ role: 'tool', toolCallId: 'c3' });
    expect(truncated[4]).toEqual({ role: 'user', content: 'u2' });
    // Trailing unfulfilled assistant toolCalls preserved for resume repair.
    expect(truncated[5]).toMatchObject({ role: 'assistant', content: 'trailing aborted' });
  });

  it('sanitizes orphan tool messages and injects cancelled placeholders for unfulfilled toolCalls', () => {
    const dirty: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'tool', toolCallId: 'orphan-0', name: 'box_exec', content: 'stale' },
      { role: 'user', content: 'start' },
      {
        role: 'assistant',
        content: 'calling two tools',
        toolCalls: [
          { id: 'tc-a', name: 'box_read_file', arguments: { path: 'a.txt' } },
          { id: 'tc-b', name: 'box_exec', arguments: { command: 'sleep 10' } },
        ],
      },
      { role: 'tool', toolCallId: 'tc-a', name: 'box_read_file', content: '{"ok":true}' },
    ];

    const clean = sanitizeWorkerMessagesForResume(dirty);
    expect(clean.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'tool']);
    expect(clean[3]).toMatchObject({ role: 'tool', toolCallId: 'tc-a', content: '{"ok":true}' });
    expect(clean[4]).toMatchObject({
      role: 'tool',
      toolCallId: 'tc-b',
      name: 'box_exec',
      isError: true,
    });
    expect(JSON.parse((clean[4] as Extract<ChatMessage, { role: 'tool' }>).content)).toMatchObject({
      ok: false,
      cancelled: true,
    });
  });

  it('repairs unfulfilled trailing toolCalls when resuming an aborted worker via messageSubagent', async () => {
    const dataDir = makeTempDir('rokbot-w15-resume-');
    const capturedBodies: Array<{ messages: Array<{ role: string; tool_call_id?: string; tool_calls?: Array<{ id: string }>; content: unknown }> }> = [];

    const mockUrl = await new Promise<string>((resolve) => {
      const srv = http.createServer(async (req, res) => {
        if (req.url === '/v1/chat/completions' && req.method === 'POST') {
          const chunks: Buffer[] = [];
          for await (const ch of req) chunks.push(ch as Buffer);
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          capturedBodies.push(body);
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Resumed cleanly!' }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address() as { port: number };
        mockServers.push({ close: () => new Promise<void>((r) => srv.close(() => r())) });
        resolve(`http://127.0.0.1:${addr.port}/v1`);
      });
    });

    const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
    servers.push(server);
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mockUrl, apiKey: 'sk-test' }],
        profiles: [{ id: 'prof-mock', name: 'Mock', providerId: 'p-mock', model: 'gpt-4o' }],
        defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
    await server.start(false);

    const abortedSessionId = 'sub-aborted-w15';
    const persistedMsgs: ChatMessage[] = [
      { role: 'system', content: 'worker system' },
      { role: 'tool', toolCallId: 'orphan-leading', name: 'box_exec', content: 'stale' },
      { role: 'user', content: 'initial task' },
      {
        role: 'assistant',
        content: 'running tools before abort',
        toolCalls: [
          { id: 'call_done_1', name: 'ListNotes', arguments: {} },
          { id: 'call_aborted_2', name: 'box_exec', arguments: { command: 'echo hi' } },
        ],
      },
      { role: 'tool', toolCallId: 'call_done_1', name: 'ListNotes', content: '{"notes":[]}' },
    ];
    server.db.upsertSubagentSession({
      id: abortedSessionId,
      parentAgentId: 'main',
      conversationAgentId: 'main',
      subagentType: 'generalPurpose',
      prompt: 'initial task',
      status: 'aborted',
      messagesJson: JSON.stringify(persistedMsgs),
      stepsCompleted: 1,
      tokensUsed: 100,
      background: false,
      startedAtMs: Date.now() - 5_000,
      endedAtMs: Date.now() - 1_000,
    });

    const res = await server.kernel.messageSubagent({
      subagentId: abortedSessionId,
      message: 'Skip that command and summarize.',
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId: admin.id,
      awaitResult: true,
    });

    expect(res.ok).toBe(true);
    expect(res.result).toBe('Resumed cleanly!');
    expect(capturedBodies).toHaveLength(1);
    const sentMsgs = capturedBodies[0]!.messages;
    expect(sentMsgs.some((m) => m.tool_call_id === 'orphan-leading')).toBe(false);
    const assistantIdx = sentMsgs.findIndex((m) => m.role === 'assistant' && m.tool_calls?.length === 2);
    expect(assistantIdx).toBeGreaterThan(0);
    expect(sentMsgs[assistantIdx + 1]).toMatchObject({ role: 'tool', tool_call_id: 'call_done_1' });
    expect(sentMsgs[assistantIdx + 2]).toMatchObject({ role: 'tool', tool_call_id: 'call_aborted_2' });
    expect(sentMsgs[assistantIdx + 3]).toMatchObject({
      role: 'user',
      content: 'Skip that command and summarize.',
    });
  });
});

describe('Bounded sticky/voice activity maps', () => {
  it('enforces 512-entry LRU cap and TTL expiration sweeps on WorkerActivity & VoiceActivity maps', () => {
    let clock = 1_000_000;
    const bounded = new BoundedTtlMap<string, { atMs: number; label: string }>({
      maxEntries: DEFAULT_ACTIVITY_MAP_MAX_ENTRIES,
      ttlMs: DEFAULT_ACTIVITY_MAP_TTL_MS,
      getTimestamp: (v) => v.atMs,
      now: () => clock,
    });

    for (let i = 0; i < 512; i++) {
      bounded.set(`conv-${i}`, { atMs: clock, label: `v-${i}` });
    }
    expect(bounded.size).toBe(512);
    // Refresh conv-0 so conv-1 becomes the oldest unused entry.
    expect(bounded.get('conv-0')?.label).toBe('v-0');
    for (let i = 512; i < 520; i++) {
      bounded.set(`conv-${i}`, { atMs: clock, label: `v-${i}` });
    }
    expect(bounded.size).toBe(512);
    expect(bounded.has('conv-0')).toBe(true);
    expect(bounded.has('conv-1')).toBe(false);
    expect(bounded.has('conv-8')).toBe(false);
    expect(bounded.has('conv-9')).toBe(true);

    // Advance past 15m TTL: expired entries are swept on read and on next write.
    clock += DEFAULT_ACTIVITY_MAP_TTL_MS + 1;
    expect(bounded.get('conv-0')).toBeUndefined();
    bounded.set('conv-fresh', { atMs: clock, label: 'fresh' });
    expect(bounded.size).toBe(1);
    expect(bounded.get('conv-fresh')?.label).toBe('fresh');

    // Verify WorkerActivity and VoiceActivity use bounded maps for all 4 tracking maps.
    const workerActivity = new WorkerActivity();
    const voiceActivity = new VoiceActivity();
    const now = Date.now();
    for (let i = 0; i < 530; i++) {
      workerActivity.lastStickyWorkerByConv.set(`c-${i}`, { subagentId: `s-${i}`, summary: 'ok', settledAtMs: now });
      voiceActivity.lastStickyVoiceWorkerByConv.set(`c-${i}`, { subagentId: `vs-${i}`, summary: 'ok', settledAtMs: now });
      voiceActivity.voiceDispatchedAgents.set(`c-${i}`, { task: 't', atMs: now });
      voiceActivity.recentVoiceWorkerOutcomesByAgent.set(`c-${i}`, [
        { subagentId: `vo-${i}`, task: 't', status: 'done', summary: 'ok', atMs: now },
      ]);
    }
    expect(workerActivity.lastStickyWorkerByConv.size).toBe(512);
    expect(voiceActivity.lastStickyVoiceWorkerByConv.size).toBe(512);
    expect(voiceActivity.voiceDispatchedAgents.size).toBe(512);
    expect(voiceActivity.recentVoiceWorkerOutcomesByAgent.size).toBe(512);
  });

  it('sweeps expired sticky worker entries in WorkerDelegation.getRecentStickyWorker even with plain Map doubles', () => {
    const plainMap = new Map<string, { subagentId: string; summary: string; settledAtMs: number }>();
    const staleAt = Date.now() - DEFAULT_ACTIVITY_MAP_TTL_MS - 10_000;
    plainMap.set('conv-stale-1', { subagentId: 's1', summary: 'old', settledAtMs: staleAt });
    plainMap.set('conv-stale-2', { subagentId: 's2', summary: 'old', settledAtMs: staleAt });
    plainMap.set('conv-live', { subagentId: 's3', summary: 'live', settledAtMs: Date.now() });

    const delegation = new WorkerDelegation({
      workerActivity: { lastStickyWorkerByConv: plainMap } as unknown as WorkerActivity,
    } as unknown as ConstructorParameters<typeof WorkerDelegation>[0]);

    expect(delegation.getRecentStickyWorker('conv-live')?.subagentId).toBe('s3');
    expect(plainMap.has('conv-stale-1')).toBe(false);
    expect(plainMap.has('conv-stale-2')).toBe(false);
    expect(plainMap.size).toBe(1);
  });
});
