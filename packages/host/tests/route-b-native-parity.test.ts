import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { isSilentSentinelText } from '../src/kernel/kernel.js';
import { buildBasePromptForRole } from '../src/kernel/prompt-assembler.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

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
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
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
        if (reply.text) {
          res.write(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: reply.text }, finish_reason: null }] })}\n\n`,
          );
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
        const usage = reply.usage ?? { prompt_tokens: 1200, completion_tokens: 30 };
        res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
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

async function bootServer(baseUrl: string, opts: { autoOnboarding?: boolean; streamingReplies?: boolean } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-routeb-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'RouteBTest' });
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
  if (opts.autoOnboarding) {
    server.kernel.setAutoOnboardingEnabled(true);
  }
  return { server, client: new HostHttpClient({ baseUrl: server.url, token }), userId: admin.id, token };
}

describe('Route B native parity', () => {
  it('detects silent sentinel placeholders and post-send bare confirmations without blocking normal prose', () => {
    expect(isSilentSentinelText('')).toBe(true);
    expect(isSilentSentinelText('   ')).toBe(true);
    expect(isSilentSentinelText('(no reply needed)')).toBe(true);
    expect(isSilentSentinelText('[NO_REPLY]')).toBe(true);
    expect(isSilentSentinelText('No response needed.')).toBe(true);
    expect(isSilentSentinelText('HEARTBEAT_OK')).toBe(true);
    expect(isSilentSentinelText('（无需回复）')).toBe(true);
    expect(isSilentSentinelText('不用回复！')).toBe(true);
    expect(isSilentSentinelText('Done.')).toBe(false);
    expect(isSilentSentinelText('Done.', { afterSend: true })).toBe(true);
    expect(isSilentSentinelText('已发送。', { afterSend: true })).toBe(true);
    expect(isSilentSentinelText('OK', { afterSend: true })).toBe(true);
    expect(isSilentSentinelText('好的，苹果当前报价 198 美元，较昨日上涨 1.2%。', { afterSend: true })).toBe(false);
    expect(isSilentSentinelText('Here is the full analysis you asked for.')).toBe(false);
  });

  it('includes silent-sentinel ban, kickstart:false batch guidance, and render_card vs canvas_create guidance in parent prompt', () => {
    const prompt = buildBasePromptForRole('parent');
    expect(prompt).toContain('(no reply needed)');
    expect(prompt).toContain('NO_REPLY');
    expect(prompt).toContain('kickstart: false');
    expect(prompt).toContain('render_card');
    expect(prompt).toContain('canvas_create');
  });

  it('emits exactly one welcome bubble when onboarding uses SendToUser followed by trailing prose', async () => {
    const mock = await startMockOpenAi(async (_body, idx) => {
      if (idx === 1) {
        return {
          toolCalls: [
            {
              id: 'call-send-1',
              name: 'SendToUser',
              arguments: { content: '你好！我是 RouteB 助手，有什么可以帮你的？' },
            },
          ],
        };
      }
      return {
        text: '你好，这是一条多余的重复问候语，不应该再作为第二个气泡发送给用户。',
      };
    });
    const { server, client } = await bootServer(mock.url, { autoOnboarding: true, streamingReplies: true });
    const created = await client.createAgent({ name: 'RouteBWelcome' });
    const agentId = created.agent.id;
    await server.kernel.drainAgent(agentId);

    const entries = server.db.getTranscriptTail(agentId, undefined, 50).entries;
    const sendMessages = entries.filter((e) => e.kind === 'send-message');
    expect(sendMessages).toHaveLength(1);
    const content = (sendMessages[0] as { message?: { content?: string } }).message?.content;
    expect(content).toBe('你好！我是 RouteB 助手，有什么可以帮你的？');
  });

  it('persists render_card and suppresses trailing (no reply needed) without triggering an empty-response retry', async () => {
    const mock = await startMockOpenAi(async (_body, idx) => {
      if (idx === 1) {
        return {
          toolCalls: [
            {
              id: 'call-card-1',
              name: 'render_card',
              arguments: {
                cardType: 'finance-quote',
                title: 'AAPL',
                data: { symbol: 'AAPL', price: 198.5, changePercent: 1.2 },
              },
            },
          ],
        };
      }
      return {
        text: '(no reply needed)',
      };
    });
    const { server, client } = await bootServer(mock.url, { autoOnboarding: false, streamingReplies: true });
    const created = await client.createAgent({ name: 'RouteBCard' });
    const agentId = created.agent.id;

    await client.sendPrompt({ agentId, clientNonce: 'rb-card-1', prompt: '展示 AAPL 行情卡片' });
    await server.kernel.drainAgent(agentId);

    // Must not trigger empty-response retry after suppressed sentinel post-render_card
    expect(mock.calls).toHaveLength(2);
    const entries = server.db.getTranscriptTail(agentId, undefined, 50).entries;
    const cards = entries.filter((e) => e.kind === 'render-card');
    expect(cards).toHaveLength(1);
    const textBubbles = entries.filter((e) => e.kind === 'send-message');
    expect(textBubbles).toHaveLength(0);
  });

  it('transitions inspectContext from estimated baseline to live reconciled usage with promptCache and resets after compactContext', async () => {
    const mock = await startMockOpenAi(async () => ({
      text: 'OK',
      usage: {
        prompt_tokens: 24_000,
        completion_tokens: 10,
        prompt_tokens_details: { cached_tokens: 18_000 },
      },
    }));
    const { server, client } = await bootServer(mock.url, { autoOnboarding: false });
    const created = await client.createAgent({ name: 'RouteBContext' });
    const agentId = created.agent.id;

    // Fresh bot: immediate estimated baseline with system + tools
    const fresh = server.kernel.inspectContext(agentId);
    expect(fresh.source).toBe('estimated');
    expect(fresh.usedTokens).toBeGreaterThan(0);
    expect(fresh.breakdown.system).toBeGreaterThan(0);
    expect(fresh.breakdown.tools).toBeGreaterThan(0);
    expect(fresh.promptCache.cacheReadTokens).toBe(0);
    expect(fresh.inFlight).toBe(false);

    // After a live turn: reconciled exact inputTokens + promptCache
    await client.sendPrompt({ agentId, clientNonce: 'rb-ctx-1', prompt: '简短回复OK两个字' });
    await server.kernel.drainAgent(agentId);

    const live = server.kernel.inspectContext(agentId);
    expect(live.source).toBe('live');
    expect(live.usedTokens).toBe(24_000);
    expect(live.promptCache.cacheReadTokens).toBe(18_000);
    expect(live.promptCache.hitRatio).toBeCloseTo(0.75, 4);
    expect(live.observedAt).toBeTypeOf('number');
    expect(live.inFlight).toBe(false);
    expect(live.model).toBe('mock-model');
    expect(live.providerName).toBe('MockProvider');
    expect(live.apiFormat).toBe('openai');
    expect(live.health).toBe('ok');
    const breakdownSum =
      live.breakdown.system +
      live.breakdown.tools +
      live.breakdown.conversation +
      live.breakdown.toolResults +
      (live.breakdown.reasoning ?? 0);
    expect(breakdownSum).toBe(24_000);

    // After compactContext: resets cleanly to estimated baseline
    const compacted = await server.kernel.compactContext(agentId, true);
    expect(compacted.snapshot.source).toBe('estimated');
    expect(compacted.snapshot.observedAt).toBeNull();
    expect(compacted.snapshot.promptCache.cacheReadTokens).toBe(0);
  });
});
