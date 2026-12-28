import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { isSilentGroupReply } from '../src/kernel/group-orchestrator.js';
import { isSilentSentinelText } from '../src/kernel/kernel.js';
import { buildBasePromptForRole } from '../src/kernel/prompt-assembler.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import {
  containsOnlyInvisibleNonWhitespace,
  hasVisibleText,
  isExplicitSilentReply,
  shouldBufferSilentPrefix,
  stripLeadingBlankOrInvisible,
} from '../src/util/silent-reply.js';

const servers: HostServer[] = [];
const mockServers: Array<{ close: () => Promise<void> }> = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(mockServers.splice(0).map((m) => m.close()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface MockChatReply {
  text?: string;
  chunks?: string[];
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}

function startMockOpenAi(
  handler: (
    body: { messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function?: { name?: string } }> },
    callIndex: number,
  ) => MockChatReply | Promise<MockChatReply>,
) {
  let count = 0;
  return new Promise<{
    url: string;
    calls: Array<{ messages: Array<{ role: string; content: unknown }> }>;
    close: () => Promise<void>;
  }>((resolve) => {
    const calls: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    const srv = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(ch as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages: Array<{ role: string; content: unknown }>;
          tools?: Array<{ function?: { name?: string } }>;
        };
        calls.push(body);
        const idx = ++count;
        const reply = await handler(body, idx);

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        const textParts = reply.chunks ?? (reply.text !== undefined ? [reply.text] : []);
        for (const piece of textParts) {
          if (piece.length > 0) {
            res.write(
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })}\n\n`,
            );
          }
        }
        if (reply.toolCalls && reply.toolCalls.length > 0) {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: reply.toolCalls.map((tc, i) => ({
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
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
        }
        res.write(
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 400, completion_tokens: 16 } })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      const close = () => new Promise<void>((r) => srv.close(() => r()));
      mockServers.push({ close });
      resolve({ url: `http://127.0.0.1:${addr.port}/v1`, calls, close });
    });
  });
}

async function bootServer(baseUrl: string, opts: { streamingReplies?: boolean } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-silent-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'SilentTest' });
  if (opts.streamingReplies) {
    server.db.setHostSettings(admin.id, 'admin', { streamingReplies: true });
  }
  server.db.saveModelConfig(
    {
      version: 1,
      providers: [{ id: 'p-mock', name: 'MockProvider', apiFormat: 'openai', baseUrl, apiKey: 'sk-mock-key-1234' }],
      profiles: [
        {
          id: 'prof-mock',
          name: 'MockM',
          providerId: 'p-mock',
          model: 'mock-model',
          contextWindowTokens: 1_000_000,
          summaryThresholdTokens: 750_000,
        },
      ],
      defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
    },
    'ok',
    null,
  );
  await server.start(false);
  return { server, client: new HostHttpClient({ baseUrl: server.url, token }), userId: admin.id, token };
}

describe('silent reply utilities', () => {
  it('detects Chinese/English silent sentinels, wrappers, and invisible-only strings without suppressing real prose', () => {
    for (const s of [
      '[无回复]',
      '（无回复）',
      '【无回复】',
      '无回复',
      '「无变化」',
      '**「无变化」**',
      '无需汇报',
      '保持静默',
      'NO_REPLY',
      '(no reply needed)',
      '[no reply]',
      '「保持静默」',
      '\u200b',
      '\u200b\ufeff\u2060',
      ' \u2800 ',
    ]) {
      expect(isSilentSentinelText(s), `expected silent sentinel: ${JSON.stringify(s)}`).toBe(true);
    }

    expect(isSilentSentinelText('.', { silenceAllowed: true })).toBe(true);
    expect(isSilentSentinelText('...', { silenceAllowed: true })).toBe(true);
    expect(isSilentSentinelText('略过', { silenceAllowed: true })).toBe(true);
    expect(isSilentSentinelText('[静默]')).toBe(true);

    // Group silence uses shared helper
    expect(isSilentGroupReply('(pass)')).toBe(true);
    expect(isSilentGroupReply('(no reply needed)')).toBe(true);
    expect(isSilentGroupReply('NO_REPLY')).toBe(true);
    expect(isSilentGroupReply('[silent]')).toBe(true);
    expect(isSilentGroupReply('略过')).toBe(true);
    expect(isSilentGroupReply('无需回复')).toBe(true);
    expect(isSilentGroupReply('[无回复]')).toBe(true);
    expect(isSilentGroupReply('「无变化」')).toBe(true);
    expect(isSilentGroupReply('\u200b')).toBe(true);

    // Invisible checks and ZWJ preservation
    expect(hasVisibleText('\u200b\ufeff\u2060')).toBe(false);
    expect(hasVisibleText(' \u2800 ')).toBe(false);
    expect(hasVisibleText('👨‍👩‍👧‍👦 你好')).toBe(true);
    expect(containsOnlyInvisibleNonWhitespace('\u200b')).toBe(true);
    expect(containsOnlyInvisibleNonWhitespace('')).toBe(false);
    expect(containsOnlyInvisibleNonWhitespace('   \n  ')).toBe(false);
    expect(stripLeadingBlankOrInvisible('\u200b\n\u200b\n👨‍👩‍👧‍👦 你好\u200b')).toBe('👨‍👩‍👧‍👦 你好');

    // Explicit silence vs accidental empty output
    expect(isExplicitSilentReply('')).toBe(false);
    expect(isExplicitSilentReply('   ')).toBe(false);
    expect(isExplicitSilentReply('\u200b')).toBe(true);
    expect(isExplicitSilentReply('[无回复]')).toBe(true);
    expect(isExplicitSilentReply('NO_REPLY')).toBe(true);

    // Normal prose must never be suppressed
    expect(isSilentSentinelText('Done.')).toBe(false);
    expect(isSilentSentinelText('今天无变化，但我另外发现了一个问题。')).toBe(false);
    expect(isSilentSentinelText('今天无变化，但我另外发现了一个问题。', { silenceAllowed: true })).toBe(false);
    expect(isSilentGroupReply('今天无变化，但我另外发现了一个问题。')).toBe(false);

    // Streaming prefix buffering
    expect(shouldBufferSilentPrefix('[')).toBe(true);
    expect(shouldBufferSilentPrefix('[无')).toBe(true);
    expect(shouldBufferSilentPrefix('[无回复]')).toBe(true);
    expect(shouldBufferSilentPrefix('\u200b')).toBe(true);
    expect(shouldBufferSilentPrefix('好的，我来帮你查一下')).toBe(false);
    expect(shouldBufferSilentPrefix('Here is')).toBe(false);
    expect(shouldBufferSilentPrefix('收到，', { silenceAllowed: true })).toBe(true);
  });

  it('documents clean NO_REPLY/empty silence in automation prompts while preserving parent markers', () => {
    const autoZh = buildBasePromptForRole('automation', undefined, { locale: 'zh' });
    const autoEn = buildBasePromptForRole('automation', undefined, { locale: 'en' });
    expect(autoZh).toContain('NO_REPLY');
    expect(autoZh).toContain('零宽字符');
    expect(autoEn).toContain('NO_REPLY');
    expect(autoEn).toContain('zero-width characters');
  });
});

describe('background job wakeup & model silence E2E', () => {
  it('suppresses [无回复] after background job exit with zero bubbles, zero SSE appends, and clean wakeup prompt', async () => {
    for (const streamingReplies of [false, true]) {
      const mock = await startMockOpenAi(async () => ({
        chunks: ['[', '无回复', ']'],
      }));
      const { server, client } = await bootServer(mock.url, { streamingReplies });
      const created = await client.createAgent({ name: '通用 bot' });
      const agentId = created.agent.id;

      const transcriptAppended: unknown[] = [];
      const publishSpy = vi.spyOn(server.bus, 'publish');

      const job = server.kernel.backgroundJobs.startJob({
        agentId,
        command: 'echo DONE_BG_TEST',
      });
      // Wait for child exit + queued hidden turn to finish
      await new Promise((r) => setTimeout(r, 350));
      await server.kernel.drainAgent(agentId);
      for (const call of publishSpy.mock.calls) {
        const [channel, payload] = call as [string, { type?: string; agentId?: string; entry?: { kind?: string } }];
        if (channel === 'transcript' && payload.type === 'appended' && payload.agentId === agentId && payload.entry?.kind === 'send-message') {
          transcriptAppended.push(payload.entry);
        }
      }
      publishSpy.mockRestore();

      expect(job.jobId).toBeTruthy();
      expect(mock.calls.length).toBe(1);
      const sentPrompt = JSON.stringify(mock.calls[0]!.messages);
      expect(sentPrompt).not.toContain('[no reply]');
      expect(sentPrompt).toContain('NO_REPLY');

      const entries = server.db.getTranscriptTail(agentId, undefined, 50).entries;
      expect(entries.filter((e) => e.kind === 'send-message')).toHaveLength(0);
      expect(transcriptAppended).toHaveLength(0);
      const rec = server.db.getAgentRecord(agentId)!;
      expect(rec.hasUnread).toBe(false);
      const notifs = server.db.db
        .prepare('SELECT COUNT(*) AS c FROM notifications WHERE agent_id = ?')
        .get(agentId) as { c: number };
      expect(notifs.c).toBe(0);
    }
  });

  it('keeps scheduled automation runs completely silent after tool calls for all quiet sentinels and zero-width text', async () => {
    const cases: Array<{ label: string; reply: MockChatReply }> = [
      { label: 'empty', reply: { text: '' } },
      { label: 'NO_REPLY', reply: { chunks: ['NO', '_REPLY'] } },
      { label: 'bracketed无变化', reply: { chunks: ['「', '无变化', '」'] } },
      { label: 'keep_silent', reply: { text: '保持静默' } },
      { label: 'zwsp', reply: { text: '\u200b' } },
      { label: 'dot', reply: { text: '.' } },
    ];

    for (const streamingReplies of [false, true]) {
      for (const tc of cases) {
        const mock = await startMockOpenAi(async (_body, idx) => {
          if (idx === 1) {
            return {
              toolCalls: [{ id: `call-list-${tc.label}`, name: 'ListTrackedTasks', arguments: {} }],
            };
          }
          return tc.reply;
        });
        const { server, client } = await bootServer(mock.url, { streamingReplies });
        const created = await client.createAgent({ name: '小红书监控' });
        const agentId = created.agent.id;
        server.db.updateAgentFields(agentId, { hasUnread: false, unreadCount: 0, notifyOnUpdatesEnabled: true });

        const appendedBubbles: unknown[] = [];
        const publishSpy = vi.spyOn(server.bus, 'publish');

        const auto = server.scheduler.createAutomation(agentId, {
          name: `Poll-${tc.label}`,
          cron: '*/15 * * * *',
          prompt: '检查小红书有没有新动态，无变化就保持静默',
          enabled: true,
        });
        await server.scheduler.triggerNow(agentId, auto.id, undefined, 'cron');
        await server.kernel.drainAgent(agentId);
        for (const call of publishSpy.mock.calls) {
          const [channel, payload] = call as [string, { type?: string; agentId?: string; entry?: { kind?: string } }];
          if (channel === 'transcript' && payload.type === 'appended' && payload.agentId === agentId && payload.entry?.kind === 'send-message') {
            appendedBubbles.push(payload.entry);
          }
        }
        publishSpy.mockRestore();

        expect(mock.calls, `streaming=${streamingReplies} case=${tc.label}`).toHaveLength(2);
        const entries = server.db.getTranscriptTail(agentId, undefined, 50).entries;
        expect(entries.filter((e) => e.kind === 'send-message'), `streaming=${streamingReplies} case=${tc.label}`).toHaveLength(0);
        expect(appendedBubbles, `streaming=${streamingReplies} case=${tc.label}`).toHaveLength(0);
        expect(server.db.getAgentRecord(agentId)!.hasUnread).toBe(false);
        const notifs = server.db.db
          .prepare('SELECT COUNT(*) AS c FROM notifications WHERE agent_id = ?')
          .get(agentId) as { c: number };
        expect(notifs.c).toBe(0);
        const runs = server.scheduler.listRuns(auto.id).runs;
        expect(runs[0]?.outputPreview ?? '').toBe('');
      }
    }
  });

  it('treats inbound webhook automations as silence-allowed without mid-turn ack or empty-response nudges', async () => {
    for (const replyText of ['', 'NO_REPLY', '\u200b']) {
      const mock = await startMockOpenAi(async (_body, idx) => {
        if (idx === 1) {
          return { toolCalls: [{ id: 'wh-tool-1', name: 'ListTrackedTasks', arguments: {} }] };
        }
        return { text: replyText };
      });
      const { server, client } = await bootServer(mock.url, { streamingReplies: true });
      const created = await client.createAgent({ name: 'Webhook监控' });
      const agentId = created.agent.id;
      const auto = server.scheduler.createAutomation(agentId, {
        name: 'InboundXhs',
        triggerType: 'webhook',
        prompt: '收到事件后先检查任务，无需汇报就保持静默',
        enabled: true,
      });

      await server.scheduler.triggerNow(agentId, auto.id, { parsed: { event: 'ping' } }, 'webhook');
      await server.kernel.drainAgent(agentId);

      expect(mock.calls).toHaveLength(2);
      const step2Messages = JSON.stringify(mock.calls[1]!.messages);
      expect(step2Messages).not.toContain('started a longer task without any user-visible reply');
      const entries = server.db.getTranscriptTail(agentId, undefined, 50).entries;
      expect(entries.filter((e) => e.kind === 'send-message')).toHaveLength(0);
    }
  });

  it('does not force EMPTY_RESPONSE_NUDGE_PROMPT after explicit silence on a normal turn, but still retries truly empty response', async () => {
    for (const silentText of ['NO_REPLY', '[无回复]', '\u200b']) {
      const mock = await startMockOpenAi(async (_body, idx) => {
        if (idx === 1) {
          return { toolCalls: [{ id: 'u-tool-1', name: 'ListTrackedTasks', arguments: {} }] };
        }
        return { text: silentText };
      });
      const { server, client } = await bootServer(mock.url, { streamingReplies: true });
      const created = await client.createAgent({ name: 'NormalSilentCheck' });
      const agentId = created.agent.id;

      await client.sendPrompt({ agentId, clientNonce: `silent-${silentText.length}`, prompt: '有新任务吗？没有就保持静默' });
      await server.kernel.drainAgent(agentId);

      expect(mock.calls).toHaveLength(2);
      const entries = server.db.getTranscriptTail(agentId, undefined, 50).entries;
      expect(entries.filter((e) => e.kind === 'send-message')).toHaveLength(0);
    }

    // Contrast: truly empty "" with 0 tool calls on a normal turn MUST still trigger EMPTY_RESPONSE_NUDGE_PROMPT
    const mockEmpty = await startMockOpenAi(async (_body, idx) => {
      if (idx === 1) return { text: '' };
      return { text: 'Recovered answer' };
    });
    const { server, client } = await bootServer(mockEmpty.url, { streamingReplies: false });
    const created = await client.createAgent({ name: 'NormalEmptyRetry' });
    const agentId = created.agent.id;

    await client.sendPrompt({ agentId, clientNonce: 'empty-retry-1', prompt: '你好' });
    await server.kernel.drainAgent(agentId);

    expect(mockEmpty.calls).toHaveLength(2);
    const entries = server.db.getTranscriptTail(agentId, undefined, 50).entries;
    const msgs = entries.filter((e) => e.kind === 'send-message');
    expect(msgs).toHaveLength(1);
    expect((msgs[0] as { message?: { content?: string } }).message?.content).toBe('Recovered answer');
  });

  it('suppresses SendToUser with zero-width or silent sentinel text and ends turn cleanly without follow-up step', async () => {
    for (const badContent of ['\u200b', '[无回复]', 'NO_REPLY']) {
      const mock = await startMockOpenAi(async () => ({
        toolCalls: [{ id: 'stu-silent-1', name: 'SendToUser', arguments: { content: badContent } }],
      }));
      const { server, client } = await bootServer(mock.url, { streamingReplies: true });
      const created = await client.createAgent({ name: 'SendToUserSilent' });
      const agentId = created.agent.id;

      await client.sendPrompt({ agentId, clientNonce: `stu-${badContent.length}-${Date.now()}`, prompt: '检查状态' });
      await server.kernel.drainAgent(agentId);

      // Must end after the single SendToUser step with zero follow-up LLM call and zero bubbles
      expect(mock.calls).toHaveLength(1);
      const entries = server.db.getTranscriptTail(agentId, undefined, 50).entries;
      expect(entries.filter((e) => e.kind === 'send-message')).toHaveLength(0);
      expect(server.db.getAgentRecord(agentId)!.hasUnread).toBe(false);
    }
  });

  it('treats pre-existing invisible-only send-message entries as invisible in DB helpers', async () => {
    const mock = await startMockOpenAi(async () => ({ text: 'ok' }));
    const { server, client } = await bootServer(mock.url);
    const created = await client.createAgent({ name: 'LegacyInvisibleDb' });
    const agentId = created.agent.id;

    const beforeSeq = server.db.nextSeq(agentId) - 1;
    server.db.appendTranscriptEntry(agentId, {
      kind: 'send-message',
      id: 'sm-zwsp-1',
      streaming: false,
      message: { type: 'text', content: '\u200b\ufeff' },
      timestampMs: Date.now(),
    });

    expect(server.db.getLatestVisibleBotReplyAfterSeq(agentId, beforeSeq)).toBeNull();
    expect(server.db.getLatestVisibleBotEntryTimestampMsAfterSeq(agentId, beforeSeq)).toBeNull();
    const tail = server.db.getTranscriptTail(agentId, undefined, 10).entries;
    const legacy = tail.find((e) => e.id === 'sm-zwsp-1') as { message?: { content?: string } } | undefined;
    expect(legacy?.message?.content).toBe('');
    void vi;
  });
});
