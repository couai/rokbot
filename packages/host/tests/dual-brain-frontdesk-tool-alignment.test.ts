import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendDegradedToolSummary,
  formatDegradedHistoricalToolCall,
  EMPTY_RESPONSE_NUDGE_PROMPT,
  UNBACKED_PROMISE_NUDGE_PROMPT,
} from '../src/kernel/engine/index.js';
import {
  buildBasePromptForRole,
  PromptAssembler,
} from '../src/kernel/prompt-assembler.js';
import type { ToolCall } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { clearExternalServiceConfigCache } from '../src/server/external-services.js';

const servers: HostServer[] = [];
const mockServers: Array<{ close: () => Promise<void> }> = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(mockServers.splice(0).map((m) => m.close()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  clearExternalServiceConfigCache();
});

beforeEach(() => {
  clearExternalServiceConfigCache();
});

interface RecordedChatBody {
  model?: string;
  messages: Array<{
    role: string;
    content: unknown;
    tool_calls?: Array<{ function?: { name?: string } }>;
    name?: string;
    tool_call_id?: string;
  }>;
  tools?: Array<{ type?: string; function?: { name?: string } }>;
}

function startMockOpenAi(
  handler: (body: RecordedChatBody, callIndex: number, res: http.ServerResponse) => void,
) {
  return new Promise<{ url: string; calls: RecordedChatBody[]; close: () => Promise<void> }>((resolve) => {
    const calls: RecordedChatBody[] = [];
    const srv = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(ch as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RecordedChatBody;
        const idx = calls.length;
        calls.push(body);
        handler(body, idx, res);
        return;
      }
      res.writeHead(404).end();
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      const close = () => new Promise<void>((r) => srv.close(() => r()));
      mockServers.push({ close });
      resolve({ url: `http://127.0.0.1:${addr.port}/v1`, calls, close });
    });
  });
}

function writeSseText(res: http.ServerResponse, text: string) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 16, total_tokens: 116 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function createServerAndAdmin() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-dual-brain-align-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
  servers.push(server);
  const admin = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'password123',
  });
  server.db.saveMemoryConfig({ enabled: false, preCompactionFlush: false, autoDreamEnabled: false });
  return { server, admin, dataDir };
}

function configureMockModel(server: HostServer, baseUrl: string) {
  server.db.saveModelConfig(
    {
      version: 1,
      providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl, apiKey: 'sk-test' }],
      profiles: [{ id: 'prof-1', name: 'Fast', providerId: 'p-mock', model: 'test-model' }],
      defaultRoute: { profileId: 'prof-1', effort: 'default', fallbacks: [] },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    },
    'ok',
    null,
  );
  server.router.reloadFromDb();
}

describe('Unified prompt assembly across roles', () => {
  it('keeps parent, group, automation and subagent prompts fully capable with zero regression', () => {
    const { server, admin } = createServerAndAdmin();
    const main = server.db.getAgentRecord('main')!;
    const assembler = new PromptAssembler(server.db);

    const baseParent = buildBasePromptForRole('parent');
    for (const name of [
      'box_exec',
      'box_read_file',
      'box_screenshot',
      'CreateAgent',
      'CreateRoutine',
      'load_skill',
      'ProposeSkillUpdate',
      'request_connector_auth',
      'canvas_create',
      'ListPlugins',
      'HostSystemInfo',
      'spawn_subagent',
      'await_subagent',
    ]) {
      expect(baseParent).toContain(name);
    }

    const parentPrompt = assembler.assemble({
      role: 'parent',
      speaker: main,
      conversation: main,
      userId: admin.id,
      boxMode: 'local',
      tryCuaDriverAvailable: true,
    });
    expect(parentPrompt.prompt).toContain('## 3. Full RokBot platform capabilities');
    expect(parentPrompt.prompt).toContain('box_exec');
    expect(parentPrompt.prompt).toContain('Fast & accurate desktop control (CUA playbook)');
    expect(parentPrompt.prompt).toContain('computer_act');
    expect(parentPrompt.prompt).toContain('Background desktop control (`computer_driver`');
    expect(parentPrompt.prompt).toContain('request_connector_auth');

    const groupPrompt = assembler.assemble({
      role: 'parent',
      speaker: main,
      conversation: main,
      userId: admin.id,
      isGroup: true,
    });
    expect(groupPrompt.prompt).toContain('## Group chat rules');
    expect(groupPrompt.prompt).toContain('box_exec');

    for (const role of ['automation', 'generalPurpose', 'computerUse', 'browserUse'] as const) {
      const assembled = assembler.assemble({
        role,
        speaker: main,
        conversation: main,
        userId: admin.id,
      });
      expect(assembled.sections.find((s) => s.key === 'base_prompt')?.content).toBe(buildBasePromptForRole(role));
    }
    const computerUse = assembler.assemble({
      role: 'computerUse',
      speaker: main,
      conversation: main,
      userId: admin.id,
    });
    expect(computerUse.prompt).toContain('computer_act');
    expect(computerUse.prompt).toContain('box_screenshot');
    const browserUse = assembler.assemble({
      role: 'browserUse',
      speaker: main,
      conversation: main,
      userId: admin.id,
    });
    expect(browserUse.prompt).toContain('web research');
    expect(browserUse.prompt).toContain('browser automation');
    const automation = assembler.assemble({
      role: 'automation',
      speaker: main,
      conversation: main,
      userId: admin.id,
    });
    expect(automation.prompt).toContain('## Automation execution contract');
    expect(automation.prompt).toContain('render_pdf');
  });
});

function appendChatLikeCompaction(
  server: HostServer,
  agentId: string,
  from: number,
  to: number,
): void {
  for (let i = from; i <= to; i++) {
    server.db.appendTranscriptEntry(agentId, {
      kind: 'message',
      id: `m-${i}`,
      role: i % 2 === 1 ? 'user' : 'assistant',
      content: `message ${i}`,
      timestampMs: 1_700_000_000_000 + i * 1000,
    });
  }
}

describe('Historical non-offered tool replay degradation', () => {
  it('formats deterministic degraded tool summaries with canonical arguments and safe truncation', () => {
    const callA: ToolCall = { id: 'c1', name: 'box_exec', arguments: { b: 2, a: { y: 1, x: 2 } } };
    const callB: ToolCall = { id: 'c1', name: 'box_exec', arguments: { a: { x: 2, y: 1 }, b: 2 } };
    const res = { output: { stdout: 'ok', stderr: '' }, isError: false };
    const formattedA = formatDegradedHistoricalToolCall(callA, res);
    const formattedB = formatDegradedHistoricalToolCall(callB, res);
    expect(formattedA).toBe(formattedB);
    expect(formattedA).toContain('not directly callable in current mode');
    expect(formattedA).toContain('action: box_exec');
    expect(formattedA).toContain('"a":{"x":2,"y":1}');
    expect(formattedA).toContain('| output:');

    const huge: ToolCall = {
      id: 'c2',
      name: 'box_read_file',
      arguments: { path: '/workspace/' + 'x'.repeat(1_000) },
    };
    const truncated = formatDegradedHistoricalToolCall(
      huge,
      { output: 'y'.repeat(5_000), isError: true },
      { maxArgsChars: 40, maxOutputChars: 60 },
    );
    expect(truncated).toContain('| error:');
    expect(truncated.length).toBeLessThan(250);
    expect(truncated).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);

    let summary = '';
    for (let i = 0; i < 60; i++) {
      const line = formatDegradedHistoricalToolCall(
        { id: `c-${i}`, name: 'box_exec', arguments: { i } },
        { output: `result-${i}-${'z'.repeat(120)}`, isError: false },
      );
      summary = appendDegradedToolSummary(summary, line, 1_200);
    }
    expect(summary.length).toBeLessThanOrEqual(1_200);
    expect(summary).toContain('historical tool execution(s) omitted');
    expect(summary).toContain('action: box_exec');
    expect(summary).toContain('result-59');

    const repeated = appendDegradedToolSummary('first\nsecond', 'third', 80);
    expect(appendDegradedToolSummary('first\nsecond', 'third', 80)).toBe(repeated);
    expect(repeated.length).toBeLessThanOrEqual(80);
  });

  it('accumulates omission counts across repeated degraded appends and preserves counts for overlong single lines', () => {
    const parseSummary = (summary: string) => {
      let omitted = 0;
      let visibleLines = 0;
      for (const raw of summary.split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        const match = /^\[\.\.\. (\d+) earlier historical tool execution\(s\) omitted \.\.\.\]$/.exec(line);
        if (match) omitted += Number(match[1]);
        else visibleLines++;
      }
      return { visibleLines, omitted };
    };

    const makeBoxExecLine = (i: number) =>
      formatDegradedHistoricalToolCall(
        {
          id: `c-${i}`,
          name: 'box_exec',
          arguments: { command: `echo step-${i}`, payload: 'p'.repeat(80) },
        },
        { output: `step-${i}-output-${'o'.repeat(300)}`, isError: false },
      );
    const runFifty = () => {
      let summary = '';
      for (let i = 0; i < 50; i++) {
        summary = appendDegradedToolSummary(summary, makeBoxExecLine(i));
      }
      return summary;
    };
    const firstRun = runFifty();
    const secondRun = runFifty();
    expect(firstRun).toBe(secondRun);
    expect(firstRun.length).toBeLessThanOrEqual(4_000);
    expect(firstRun).toContain('echo step-0');
    expect(firstRun).toContain('echo step-49');
    expect(firstRun).toContain('earlier historical tool execution(s) omitted');
    const parsedFifty = parseSummary(firstRun);
    expect(parsedFifty.omitted).toBeGreaterThan(0);
    expect(parsedFifty.visibleLines + parsedFifty.omitted).toBe(50);

    const runOverlong = () => {
      let summary = '';
      for (let i = 0; i < 5; i++) {
        summary = appendDegradedToolSummary(summary, `L${i}-${'x'.repeat(5_000)}`);
      }
      return summary;
    };
    const overlongA = runOverlong();
    const overlongB = runOverlong();
    expect(overlongA).toBe(overlongB);
    expect(overlongA.length).toBeLessThanOrEqual(4_000);
    expect(overlongA).toContain('[... 4 earlier historical tool execution(s) omitted ...]');
    expect(overlongA).toContain('L4-');
    const parsedOverlong = parseSummary(overlongA);
    expect(parsedOverlong.omitted).toBe(4);
    expect(parsedOverlong.visibleLines + parsedOverlong.omitted).toBe(5);
  });

  it('keeps standard nudge prompt exports', () => {
    expect(EMPTY_RESPONSE_NUDGE_PROMPT).toBe(
      '<system_reminder>Please continue. Respond to the user or make tool calls.</system_reminder>',
    );
    expect(UNBACKED_PROMISE_NUDGE_PROMPT).toContain('[Follow-up check]');
  });
});

describe('markBranchedFromSeq preserves context-compaction checkpoints older than rollback point', () => {
  it('keeps compaction active when compactedThroughSeq < minSeq', () => {
    const { server } = createServerAndAdmin();
    const bot = server.db.listAllAgentRecords()[0]!;
    appendChatLikeCompaction(server, bot.id, 1, 20);
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'context-compaction',
      id: 'cmp-old-range',
      summary: '[Auto-compacted]',
      isSummary: true,
      compactedCount: 10,
      compactedThroughSeq: 10,
      timestampMs: Date.now(),
    });
    const branched = server.db.markBranchedFromSeq(bot.id, 12);
    expect(branched).not.toContain('cmp-old-range');
    expect(Boolean((server.db.getTranscriptEntry(bot.id, 'cmp-old-range') as { branched?: boolean } | null)?.branched)).toBe(false);
    expect(server.db.getLatestActiveCompaction(bot.id)?.id).toBe('cmp-old-range');
    for (let i = 12; i <= 20; i++) {
      expect(Boolean((server.db.getTranscriptEntry(bot.id, `m-${i}`) as { branched?: boolean } | null)?.branched)).toBe(true);
    }
  });

  it('still branches compaction when compactedThroughSeq >= minSeq or absent (manual full compaction)', () => {
    const { server } = createServerAndAdmin();
    const bot = server.db.listAllAgentRecords()[0]!;
    appendChatLikeCompaction(server, bot.id, 1, 20);
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'context-compaction',
      id: 'cmp-overlapping',
      summary: '[Auto-compacted]',
      isSummary: true,
      compactedThroughSeq: 15,
      timestampMs: Date.now(),
    });
    const branched = server.db.markBranchedFromSeq(bot.id, 12);
    expect(branched).toContain('cmp-overlapping');
    expect(Boolean((server.db.getTranscriptEntry(bot.id, 'cmp-overlapping') as { branched?: boolean } | null)?.branched)).toBe(true);
    expect(server.db.getLatestActiveCompaction(bot.id)).toBeNull();

    appendChatLikeCompaction(server, bot.id, 21, 30);
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'context-compaction',
      id: 'cmp-manual',
      summary: '[Manual summary]',
      isSummary: true,
      compactedEntriesCount: 12,
      timestampMs: Date.now(),
    });
    const branched2 = server.db.markBranchedFromSeq(bot.id, 22);
    expect(branched2).toContain('cmp-manual');
    expect(Boolean((server.db.getTranscriptEntry(bot.id, 'cmp-manual') as { branched?: boolean } | null)?.branched)).toBe(true);
  });

  it('keeps compaction when regenerating/editing/rolling back to messages after compactedThroughSeq, and branches on older ones', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-dual-brain-branch-'));
    tmpDirs.push(dataDir);
    const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
    servers.push(server);
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    const admin = server.db.getUserByUsername('admin')!;
    const rpcCtx = {
      user: server.db.getUserById(admin.id)!,
      hasAdminStepUp: true,
      tokenId: 'test',
      deviceId: 'test',
      scopes: [] as string[],
      expiresAtMs: Date.now() + 60_000,
    };
    const dispatch = (method: string, args: Record<string, unknown>) =>
      server.rpc.dispatch(method, args, rpcCtx, { headers: {} } as never) as Promise<Record<string, unknown>>;
    const createBot = async (name: string) =>
      ((await dispatch('createAgent', { name, kickstart: false })).agent as { id: string }).id;
    const addCompaction = (agentId: string, id: string, through: number) => {
      server.db.appendTranscriptEntry(agentId, {
        kind: 'context-compaction',
        id,
        summary: '[Auto-compacted]',
        isSummary: true,
        compactedThroughSeq: through,
        timestampMs: Date.now(),
      });
    };
    const isBranched = (agentId: string, entryId: string) =>
      Boolean((server.db.getTranscriptEntry(agentId, entryId) as { branched?: boolean } | null)?.branched);

    // regenerate on seq > compactedThroughSeq (14 > 10) keeps compaction active
    const regenNewer = await createBot('RegenNewer');
    appendChatLikeCompaction(server, regenNewer, 1, 20);
    addCompaction(regenNewer, 'cmp-regen-newer', 10);
    const regenRes = await dispatch('regenerateMessage', { agentId: regenNewer, entryId: 'm-14' });
    expect(regenRes.ok).toBe(true);
    await server.kernel.drainAgent(regenNewer);
    expect(isBranched(regenNewer, 'cmp-regen-newer')).toBe(false);
    expect(server.db.getLatestActiveCompaction(regenNewer)?.id).toBe('cmp-regen-newer');

    // editMessage(rerun) on seq > compactedThroughSeq (13 > 10) keeps compaction active
    const editNewer = await createBot('EditNewer');
    appendChatLikeCompaction(server, editNewer, 1, 20);
    addCompaction(editNewer, 'cmp-edit-newer', 10);
    const editRes = await dispatch('editMessage', {
      agentId: editNewer,
      entryId: 'm-13',
      content: 'edited question',
      rerun: true,
    });
    expect(editRes.ok).toBe(true);
    await server.kernel.drainAgent(editNewer);
    expect(isBranched(editNewer, 'cmp-edit-newer')).toBe(false);
    expect(server.db.getLatestActiveCompaction(editNewer)?.id).toBe('cmp-edit-newer');

    // rollBack after compactedThroughSeq keeps compaction active
    const rollbackNewer = await createBot('RollbackNewer');
    appendChatLikeCompaction(server, rollbackNewer, 1, 20);
    addCompaction(rollbackNewer, 'cmp-rollback-newer', 10);
    const rollbackRes = await dispatch('rollBackConversation', { id: rollbackNewer, toEntryId: 'm-12' });
    expect(rollbackRes.ok).toBe(true);
    expect(isBranched(rollbackNewer, 'cmp-rollback-newer')).toBe(false);
    expect(server.db.getLatestActiveCompaction(rollbackNewer)?.id).toBe('cmp-rollback-newer');

    // editMessage hitting compactedThroughSeq === editedSeq branches the stale compaction so the
    // edited message is not skipped by buildChatHistory's compaction boundary.
    const editBoundary = await createBot('EditBoundary');
    appendChatLikeCompaction(server, editBoundary, 1, 20);
    const boundarySeq = Number(
      (server.db.getTranscriptEntry(editBoundary, 'm-13') as { seq?: number } | null)?.seq,
    );
    expect(Number.isFinite(boundarySeq)).toBe(true);
    addCompaction(editBoundary, 'cmp-edit-boundary', boundarySeq);
    const editBoundaryRes = await dispatch('editMessage', {
      agentId: editBoundary,
      entryId: 'm-13',
      content: 'edited exactly at compaction boundary',
      rerun: true,
    });
    expect(editBoundaryRes.ok).toBe(true);
    await server.kernel.drainAgent(editBoundary);
    expect(isBranched(editBoundary, 'cmp-edit-boundary')).toBe(true);
    expect(server.db.getLatestActiveCompaction(editBoundary)).toBeNull();

    // regenerate / edit on seq <= compactedThroughSeq (via sequence 5 <= 15) still branches compaction
    const regenOlder = await createBot('RegenOlder');
    appendChatLikeCompaction(server, regenOlder, 1, 20);
    addCompaction(regenOlder, 'cmp-regen-older', 15);
    const regenOlderRes = await dispatch('regenerateMessage', { agentId: regenOlder, entryId: 'm-5' });
    expect(regenOlderRes.ok).toBe(true);
    await server.kernel.drainAgent(regenOlder);
    expect(isBranched(regenOlder, 'cmp-regen-older')).toBe(true);

    const editOlder = await createBot('EditOlder');
    appendChatLikeCompaction(server, editOlder, 1, 20);
    addCompaction(editOlder, 'cmp-edit-older', 15);
    const editOlderRes = await dispatch('editMessage', {
      agentId: editOlder,
      entryId: 'm-9',
      content: 'edited old question',
      rerun: true,
    });
    expect(editOlderRes.ok).toBe(true);
    await server.kernel.drainAgent(editOlder);
    expect(isBranched(editOlder, 'cmp-edit-older')).toBe(true);
  }, 30_000);
});
