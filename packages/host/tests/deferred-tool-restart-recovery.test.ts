import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatDeferredToolCatalog } from '../src/kernel/engine/deferred-tools.js';
import { detectPhantomDispatchText } from '../src/kernel/engine/frontdesk-triage.js';
import { DEFERRED_TOOL_EMPTY_RESPONSE_NUDGE_PROMPT } from '../src/kernel/engine/turn-state.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

interface RecordedChatBody {
  model?: string;
  tools?: Array<{ type: string; function: { name: string } }>;
  messages: Array<{ role: string; content: unknown; tool_calls?: unknown[]; tool_call_id?: string }>;
}

function startMockOpenAi(
  handler: (body: RecordedChatBody, callIndex: number) => {
    text?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  },
) {
  const bodies: RecordedChatBody[] = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(ch as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RecordedChatBody;
      const idx = bodies.length;
      bodies.push(body);
      const out = handler(body, idx);

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      if (out.text) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: out.text }, finish_reason: null }] })}\n\n`);
      }
      if (out.toolCalls && out.toolCalls.length > 0) {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: out.toolCalls.map((tc, i) => ({
                    index: i,
                    id: tc.id,
                    type: 'function',
                    function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                  })),
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
      }
      res.write(
        `data: ${JSON.stringify({
          choices: [],
          usage: { prompt_tokens: 1000, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 800 } },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise<{ url: string; bodies: RecordedChatBody[]; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        bodies,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function configureMockModel(server: HostServer, baseUrl: string) {
  server.db.saveModelConfig({
    providers: [{ id: 'mock-prov', name: 'Mock', apiFormat: 'openai', baseUrl, apiKey: 'sk-test-123456' }],
    profiles: [{ id: 'mock-prof', name: 'Mock', providerId: 'mock-prov', model: 'mock-model' }],
    defaultRoute: { profileId: 'mock-prof' },
  });
  server.router.reloadFromDb();
}

function toolNames(body: RecordedChatBody): string[] {
  return (body.tools ?? []).map((t) => t.function.name);
}

describe('deferred tool restart recovery & strict-gateway fallback', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function bootOnDir(dataDir: string, baseUrl: string, setupFirstRun: boolean) {
    const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
    const admin = setupFirstRun
      ? server.auth.setupFirstRun({ username: 'admin', password: 'password123' })
      : server.db.listUsers().find((u) => u.role === 'admin')!;
    server.db.saveMemoryConfig({ enabled: false, preCompactionFlush: false, autoDreamEnabled: false });
    configureMockModel(server, baseUrl);
    await server.start(false);
    return { server, admin };
  }

  it('instructs models to load deferred tools via ToolSearch before calling', () => {
    const text = formatDeferredToolCatalog([
      { name: 'plugin_agy_remote_conversations', summary: '[plugin:agy-remote] List conversations' },
    ]);
    expect(text).toContain('ToolSearch');
    expect(text).toContain('before calling');
    expect(text.toLowerCase()).not.toContain('call directly');
  });

  it('hydrates active deferred tools across Host restart (inline ToolSearch + micro-compacted + direct tool-call) and respects compaction boundary', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-deferred-hydrate-'));
    const mock = await startMockOpenAi(() => ({ text: 'ok' }));
    cleanups.push(async () => {
      await mock.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const first = await bootOnDir(tmpDir, mock.url, true);
    const bot = first.server.db.listAllAgentRecords()[0]!;
    const now = Date.now();

    // Older entries BEFORE compaction boundary: must NOT be hydrated after restart.
    first.server.db.appendTranscriptEntry(bot.id, {
      kind: 'tool-call',
      id: 'tc-old-before-cmp',
      toolCallId: 'call-old-1',
      name: 'HostSystemInfo',
      input: {},
      status: 'done',
      timestampMs: now - 10_000,
    });
    first.server.db.appendTranscriptEntry(bot.id, {
      kind: 'tool-result',
      id: 'tr-old-before-cmp',
      toolCallId: 'call-old-1',
      output: { ok: true, activated: ['HostSystemInfo'] },
      isError: false,
      timestampMs: now - 9_900,
    });
    const cmp = first.server.db.appendTranscriptEntry(bot.id, {
      kind: 'context-compaction',
      id: 'cmp-boundary',
      summary: 'Earlier work compacted',
      isSummary: true,
      compactedEntriesCount: 2,
      timestampMs: now - 9_000,
    });
    first.server.db.updateTranscriptEntry(bot.id, {
      ...cmp,
      compactedThroughSeq: cmp.seq! - 1,
    } as typeof cmp);

    // Active post-compaction entries:
    // 1. Inline ToolSearch result activating ListPlugins
    first.server.db.appendTranscriptEntry(bot.id, {
      kind: 'tool-call',
      id: 'tc-search-1',
      toolCallId: 'call-search-1',
      name: 'ToolSearch',
      input: { names: ['ListPlugins'] },
      status: 'done',
      timestampMs: now - 5_000,
    });
    first.server.db.appendTranscriptEntry(bot.id, {
      kind: 'tool-result',
      id: 'tr-search-1',
      toolCallId: 'call-search-1',
      output: { ok: true, found: true, activated: ['ListPlugins'], tools: [] },
      isError: false,
      timestampMs: now - 4_900,
    });
    // 2. Micro-compacted ToolSearch result + subsequent direct tool-call for CreateRoutine
    first.server.db.appendTranscriptEntry(bot.id, {
      kind: 'tool-call',
      id: 'tc-search-2',
      toolCallId: 'call-search-2',
      name: 'ToolSearch',
      input: { names: ['CreateRoutine'] },
      status: 'done',
      timestampMs: now - 4_000,
    });
    first.server.db.appendTranscriptEntry(bot.id, {
      kind: 'tool-result',
      id: 'tr-search-2',
      toolCallId: 'call-search-2',
      output: {
        microCompacted: true,
        spillId: 'sp-mock-1',
        originalChars: 1200,
        summary: '[micro-compacted: ToolSearch output archived]',
      },
      isError: false,
      timestampMs: now - 3_900,
    });
    first.server.db.appendTranscriptEntry(bot.id, {
      kind: 'tool-call',
      id: 'tc-routine-call',
      toolCallId: 'call-routine-1',
      name: 'CreateRoutine',
      input: { name: 'check' },
      status: 'done',
      timestampMs: now - 3_800,
    });
    first.server.db.appendTranscriptEntry(bot.id, {
      kind: 'tool-result',
      id: 'tr-routine-call',
      toolCallId: 'call-routine-1',
      output: { ok: true },
      isError: false,
      timestampMs: now - 3_700,
    });

    await first.server.stop();

    // Boot a brand-new HostServer against the same dataDir (simulating v0.3.5 restart).
    const second = await bootOnDir(tmpDir, mock.url, false);
    cleanups.push(() => second.server.stop());

    second.server.kernel.sendPrompt({
      agentId: bot.id,
      userId: second.admin.id,
      clientNonce: 'after-restart-1',
      prompt: '进展如何',
    });
    await second.server.kernel.drainAgent(bot.id);

    expect(mock.bodies.length).toBeGreaterThanOrEqual(1);
    const offered = toolNames(mock.bodies[0]!);
    expect(offered).toContain('ListPlugins');
    expect(offered).toContain('CreateRoutine');
    expect(offered).not.toContain('HostSystemInfo');
  });

  it('nudges with ToolSearch instructions when a strict gateway strips an unloaded tool call (empty body)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-strict-empty-'));
    const mock = await startMockOpenAi((body, idx) => {
      if (idx === 0) {
        // Simulate strict gateway stripping an unloaded ListPlugins tool call -> empty response.
        expect(toolNames(body)).not.toContain('ListPlugins');
        return { text: '' };
      }
      if (idx === 1) {
        const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
        expect(String(lastUser?.content ?? '')).toBe(DEFERRED_TOOL_EMPTY_RESPONSE_NUDGE_PROMPT);
        expect(String(lastUser?.content ?? '')).toContain('ToolSearch');
        return { toolCalls: [{ id: 'ts-1', name: 'ToolSearch', arguments: { names: ['ListPlugins'] } }] };
      }
      if (idx === 2) {
        expect(toolNames(body)).toContain('ListPlugins');
        return { toolCalls: [{ id: 'lp-1', name: 'ListPlugins', arguments: {} }] };
      }
      return { text: '已列出插件。' };
    });
    cleanups.push(async () => {
      await mock.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const { server, admin } = await bootOnDir(tmpDir, mock.url, true);
    cleanups.push(() => server.stop());
    const bot = server.db.listAllAgentRecords()[0]!;

    server.kernel.sendPrompt({
      agentId: bot.id,
      userId: admin.id,
      clientNonce: 'strict-empty-1',
      prompt: '看看有哪些插件',
    });
    await server.kernel.drainAgent(bot.id);

    expect(mock.bodies).toHaveLength(4);
    const entries = server.db.getTranscriptTail(bot.id, undefined, 20).entries;
    const replies = entries.filter((e) => e.kind === 'send-message');
    expect(replies).toHaveLength(1);
    expect((replies[0] as { message?: { content?: string } }).message?.content).toBe('已列出插件。');
  });

  it('removes dangling action preamble and nudges with ToolSearch when strict gateway strips tool call after preamble', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-strict-preamble-'));
    const mock = await startMockOpenAi((body, idx) => {
      if (idx === 0) {
        // Simulate strict gateway keeping leading preamble sentence while stripping unloaded tool call.
        return { text: '我看一下反重力那边几个任务现在的状态。' };
      }
      if (idx === 1) {
        const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
        expect(String(lastUser?.content ?? '')).toContain('ToolSearch');
        return { toolCalls: [{ id: 'ts-2', name: 'ToolSearch', arguments: { names: ['ListPlugins'] } }] };
      }
      if (idx === 2) {
        expect(toolNames(body)).toContain('ListPlugins');
        return { toolCalls: [{ id: 'lp-2', name: 'ListPlugins', arguments: {} }] };
      }
      return { text: '已查到状态。' };
    });
    cleanups.push(async () => {
      await mock.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const { server, admin } = await bootOnDir(tmpDir, mock.url, true);
    cleanups.push(() => server.stop());
    const bot = server.db.listAllAgentRecords()[0]!;

    server.kernel.sendPrompt({
      agentId: bot.id,
      userId: admin.id,
      clientNonce: 'strict-preamble-1',
      prompt: '进展如何',
    });
    await server.kernel.drainAgent(bot.id);

    expect(mock.bodies).toHaveLength(4);
    const entries = server.db.getTranscriptTail(bot.id, undefined, 20).entries;
    const replies = entries.filter((e) => e.kind === 'send-message');
    expect(replies).toHaveLength(1);
    expect((replies[0] as { message?: { content?: string } }).message?.content).toBe('已查到状态。');
  });

  it('detects preamble-only phantom dispatch sentences without false positives', () => {
    expect(detectPhantomDispatchText('我看一下反重力那边几个任务现在的状态。')).toBe(true);
    expect(detectPhantomDispatchText('我拉取反重力最近会话的状态，查看具体卡在哪一步。')).toBe(true);
    expect(detectPhantomDispatchText('我查一下反重力那边的任务状态。')).toBe(true);
    expect(detectPhantomDispatchText('Let me check the current status of the Antigravity tasks.')).toBe(true);

    expect(detectPhantomDispatchText('你是想统计包含测试代码还是只看业务代码？')).toBe(false);
    expect(detectPhantomDispatchText('我查了一下，目前没有正在运行的任务。')).toBe(false);
    expect(detectPhantomDispatchText('我已经帮你查过了，状态正常。')).toBe(false);
    expect(detectPhantomDispatchText('我看一下午都在忙这个，没来得及。')).toBe(false);
    expect(detectPhantomDispatchText('统计结果如下：\n- host: 120k lines')).toBe(false);
    expect(detectPhantomDispatchText('在的，有什么需要我做的？')).toBe(false);
  });
});
