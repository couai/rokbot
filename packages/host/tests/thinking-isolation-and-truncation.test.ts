import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { LENGTH_REASONING_TRUNCATION_PROMPT } from '../src/kernel/engine/turn-state.js';
import { createAnthropicProvider } from '../src/kernel/providers/anthropic.js';
import { createOpenAiChatProvider } from '../src/kernel/providers/openai-chat.js';
import { createOpenAiResponsesProvider } from '../src/kernel/providers/openai-responses.js';
import { stripThinkTagBlocks, ThinkTagSplitter } from '../src/kernel/providers/think-tag-filter.js';
import type { StreamEvent } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { uuid } from '../src/util/ids.js';

describe('Thinking isolation, length truncation continuation, and hidden-turn silence', () => {
  const cleanups: Array<{ server?: HostServer; httpServer?: http.Server; dir?: string }> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const c = cleanups.pop()!;
      if (c.server) await c.server.stop();
      if (c.httpServer) await new Promise<void>((r) => c.httpServer!.close(() => r()));
      if (c.dir) fs.rmSync(c.dir, { recursive: true, force: true });
    }
  });

  async function setupMockServer(
    handler: (body: { messages: Array<{ role: string; content: unknown }> }, callIndex: number) => Array<Record<string, unknown>>,
  ) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-think-iso-'));
    cleanups.push({ dir });

    let calls = 0;
    const recordedBodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    const mockUpstream = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          calls += 1;
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            messages: Array<{ role: string; content: unknown }>;
          };
          recordedBodies.push(body);
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          const frames = handler(body, calls);
          for (const frame of frames) {
            res.write(`data: ${JSON.stringify(frame)}\n\n`);
          }
          res.write('data: [DONE]\n\n');
          res.end();
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => mockUpstream.listen(0, '127.0.0.1', r));
    cleanups.push({ httpServer: mockUpstream });
    const port = (mockUpstream.address() as { port: number }).port;

    const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: false });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    cleanups.push({ server });

    const paired = server.auth.pair(
      { deviceName: 'Desktop', platform: 'desktop', clientDeviceId: 'ti-1', password: 'password123' },
      server.url,
    );
    const client = new HostHttpClient({ baseUrl: server.url, token: paired.token });

    await fetch(`${server.url}/local/model`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${paired.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test' }],
        profiles: [{ id: 'prof-mock', name: 'Mock', providerId: 'p-mock', model: 'deepseek-v4.1-flash' }],
        defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      }),
    });

    return { server, client, token: paired.token, getCalls: () => calls, recordedBodies };
  }

  it('ThinkTagSplitter isolates <think>/<thinking>/<thought>/<reasoning> everywhere while preserving code blocks', () => {
    const splitter = new ThinkTagSplitter();
    const chunks = [
      '  \n<think',
      'ing>first internal note</thinking>\n\n',
      'Hello user.\n',
      '<thought>mid-stream deliberation</thought>\n',
      '```xml\n<think>keep inside fence</think>\n```\n',
      'Also use `<reasoning>inline</reasoning>` carefully.\n',
      '<reasoning>hidden tail</rea',
      'soning>\nFinal line.',
    ];
    const events = [...chunks.flatMap((c) => splitter.push(c)), ...splitter.finish()];
    const reasoning = events.filter((e) => e.type === 'reasoning').map((e) => e.delta).join('');
    const text = events.filter((e) => e.type === 'text').map((e) => e.delta).join('');

    expect(reasoning).toContain('first internal note');
    expect(reasoning).toContain('mid-stream deliberation');
    expect(reasoning).toContain('hidden tail');
    expect(text).toContain('Hello user.');
    expect(text).toContain('```xml\n<think>keep inside fence</think>\n```');
    expect(text).toContain('`<reasoning>inline</reasoning>`');
    expect(text).toContain('Final line.');
    expect(text).not.toContain('first internal note');
    expect(text).not.toContain('mid-stream deliberation');
    expect(text).not.toContain('hidden tail');

    expect(stripThinkTagBlocks('<thought>secret</thought>\nVisible answer')).toBe('Visible answer');
    // Orphan leading closing tag (prefill-opened thinking block) discards prefix before close tag
    expect(stripThinkTagBlocks('Internal draft...</think>\nFinal answer')).toBe('Final answer');
    // Chained `<` prefix-flush bug: `<<think>` must still strip `<think>...</think>`
    expect(stripThinkTagBlocks('<<think>secret</think>ok')).toBe('<ok');
    // Extended tags, attributes, and special delimiters
    expect(
      stripThinkTagBlocks(
        '<antThinking>a</antThinking><inner_monologue>b</inner_monologue><reflection>c</reflection><scratchpad>d</scratchpad>' +
          '<thought type="internal">e</thought><|thought|>f<|/thought|><|think|>g<|/think|><|begin_of_thought|>h<|end_of_thought|>Clean',
      ),
    ).toBe('Clean');
    // Preserve code examples containing closing tags and special delimiters
    expect(stripThinkTagBlocks('Use `</think>` and `<think>x</think>` literally.')).toBe(
      'Use `</think>` and `<think>x</think>` literally.',
    );

    // Streaming orphan close emits discard-prefix-as-reasoning once, not on later stray close tags
    const orphanSplitter = new ThinkTagSplitter();
    const orphanEvents = [
      ...orphanSplitter.push('prefill thought '),
      ...orphanSplitter.push('still thinking</th'),
      ...orphanSplitter.push('ink>\n\nReal reply</think> tail'),
      ...orphanSplitter.finish(),
    ];
    expect(orphanEvents.filter((e) => e.type === 'discard-prefix-as-reasoning')).toHaveLength(1);
    let reconstructed = '';
    for (const ev of orphanEvents) {
      if (ev.type === 'discard-prefix-as-reasoning') reconstructed = '';
      else if (ev.type === 'text') reconstructed += ev.delta;
    }
    expect(reconstructed).toBe('Real reply tail');
  });

  it('handles OpenAI-compat thinking/thought/reasoning_details and array content without leaking to transcript', async () => {
    const { server, client } = await setupMockServer(() => [
      { choices: [{ delta: { thinking: 'Hidden thinking field. ' }, finish_reason: null }] },
      { choices: [{ delta: { thought: 'Hidden thought field. ' }, finish_reason: null }] },
      { choices: [{ delta: { reasoning_details: [{ text: 'Hidden details.' }] }, finish_reason: null }] },
      {
        choices: [
          {
            delta: {
              content: [
                { type: 'thinking', thinking: 'Array thinking block.' },
                { type: 'text', text: '<reasoning>Inline tag.</reasoning>\nClean final reply.' },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]);

    await client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: 'Test fields' });
    await server.kernel.drainAgent('main');

    const tail = (await client.getAgentTranscriptTail({ id: 'main' })).entries;
    const replies = tail
      .filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
    expect(replies).toEqual(['Clean final reply.']);
    expect(tail.some((e) => e.kind === 'reasoning' || e.kind === 'thinking')).toBe(false);
  });

  it('stitches mid-word length truncation into a single bubble and uses reasoning-safe prompt when reasoning truncated', async () => {
    // 1. Mid-word text truncation should stitch cleanly into ONE bubble ("Use triplets.").
    const h1 = await setupMockServer((body, callIdx) => {
      if (callIdx === 1) {
        return [
          { choices: [{ delta: { reasoning_content: 'Think...' }, finish_reason: null }] },
          { choices: [{ delta: { content: 'Use tri' }, finish_reason: 'length' }] },
        ];
      }
      expect(body.messages.at(-1)?.role).toBe('user');
      expect(String(body.messages.at(-1)?.content ?? '')).toContain('exceeded the output token limit');
      return [
        { choices: [{ delta: { content: 'plets.' }, finish_reason: 'stop' }] },
      ];
    });

    await h1.client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: 'Say triplets' });
    await h1.server.kernel.drainAgent('main');

    const tail1 = h1.server.db.getTranscriptTail('main', undefined, 20).entries;
    const replies1 = tail1
      .filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
    expect(replies1).toEqual(['Use triplets.']);

    // 2. Reasoning-only truncation (empty textAccum) must NOT ask to "Continue from where you left off"
    const h2 = await setupMockServer((body, callIdx) => {
      if (callIdx === 1) {
        return [
          { choices: [{ delta: { reasoning_content: 'Long unfinished thought ending mid' }, finish_reason: 'length' }] },
        ];
      }
      expect(String(body.messages.at(-1)?.content ?? '')).toBe(LENGTH_REASONING_TRUNCATION_PROMPT);
      return [
        { choices: [{ delta: { content: 'Here is the direct concise answer.' }, finish_reason: 'stop' }] },
      ];
    });

    await h2.client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: 'Give concise answer' });
    await h2.server.kernel.drainAgent('main');

    const tail2 = h2.server.db.getTranscriptTail('main', undefined, 20).entries;
    const replies2 = tail2
      .filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
    expect(replies2).toEqual(['Here is the direct concise answer.']);
  });

  it('does not nudge silence-allowed hidden turns with empty-response or promise retries', async () => {
    const h = await setupMockServer((_body, callIdx) => {
      if (callIdx === 1) {
        return [
          { choices: [{ delta: { reasoning_content: 'Nothing worth reporting to user.' }, finish_reason: null }] },
          { choices: [{ delta: { content: '**NO_REPLY**' }, finish_reason: 'stop' }] },
        ];
      }
      return [{ choices: [{ delta: { content: 'SHOULD_NOT_BE_CALLED' }, finish_reason: 'stop' }] }];
    });

    await h.server.kernel.runHiddenTurn('main', 'admin', 'Background event notification', { role: 'parent' });
    await h.server.kernel.drainAgent('main');

    expect(h.getCalls()).toBe(1);
    const tail = h.server.db.getTranscriptTail('main', undefined, 20).entries;
    expect(tail.filter((e) => e.kind === 'send-message')).toHaveLength(0);
  });

  it('strips legacy <think> blocks from buildChatHistory and avoids trailing assistant prefill on follow-up turns', async () => {
    const h = await setupMockServer(() => [
      { choices: [{ delta: { content: 'Follow-up completed.' }, finish_reason: 'stop' }] },
    ]);

    h.server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'u-hist-1',
      role: 'user',
      content: 'Initial question',
      timestampMs: Date.now() - 2000,
    });
    h.server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'r-hist-1',
      message: { type: 'text', content: '<think>legacy leaked thought</think>\nInitial answer.' },
      timestampMs: Date.now() - 1000,
    });

    h.server.kernel.runFollowUpTurn('main', 'admin', '');
    await h.server.kernel.drainAgent('main');

    expect(h.recordedBodies).toHaveLength(1);
    const sentMessages = h.recordedBodies[0]!.messages;
    const prevAssistant = sentMessages.find((m) => m.role === 'assistant');
    expect(prevAssistant?.content).toBe('Initial answer.');
    expect(String(prevAssistant?.content ?? '')).not.toContain('legacy leaked thought');
    expect(sentMessages.at(-1)?.role).toBe('user');
  });

  it('retroactively removes a streamed bubble when an orphan leading </think> arrives', async () => {
    const h = await setupMockServer(() => [
      { choices: [{ delta: { content: 'Prefill internal analysis before tag. ' }, finish_reason: null }] },
      { choices: [{ delta: { content: 'Still drafting...</think>\n\nClean final answer.' }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]);
    await fetch(`${h.server.url}/local/settings`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${h.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ streamingReplies: true }),
    });

    await h.client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: 'Answer cleanly' });
    await h.server.kernel.drainAgent('main');

    const tail = h.server.db.getTranscriptTail('main', undefined, 20).entries;
    const replies = tail
      .filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
    expect(replies).toEqual(['Clean final answer.']);
  });

  it('suppresses post-SendToUser untagged self-talk (streaming OFF and ON) and post-SendToUser length retries', async () => {
    for (const streamingReplies of [false, true]) {
      const h = await setupMockServer((_body, callIdx) => {
        if (callIdx === 1) {
          return [
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'tc-stu-1',
                        type: 'function',
                        function: {
                          name: 'SendToUser',
                          arguments: JSON.stringify({ content: '已经派反重力去修了，修完发你。' }),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
            { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
          ];
        }
        return [
          {
            choices: [
              {
                delta: {
                  content:
                    'plets.\n\nWait — I should double-check my claim "decode 100% fails" is right.\n\nI\'ll end. Not needed.',
                },
                finish_reason: 'stop',
              },
            ],
          },
        ];
      });
      await fetch(`${h.server.url}/local/settings`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${h.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ streamingReplies }),
      });

      await h.client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: '修一下头像' });
      await h.server.kernel.drainAgent('main');

      const replies = h.server.db
        .getTranscriptTail('main', undefined, 20)
        .entries.filter((e) => e.kind === 'send-message')
        .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
      expect(replies).toEqual(['已经派反重力去修了，修完发你。']);
    }

    // Length truncation after SendToUser must NOT trigger continuation retry
    const hLen = await setupMockServer((_body, callIdx) => {
      if (callIdx === 1) {
        return [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'tc-stu-len',
                      type: 'function',
                      function: {
                        name: 'SendToUser',
                        arguments: JSON.stringify({ content: '已处理完成。' }),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ];
      }
      return [{ choices: [{ delta: { reasoning_content: 'Long post-send thought' }, finish_reason: 'length' }] }];
    });
    await hLen.client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: '完成吧' });
    await hLen.server.kernel.drainAgent('main');
    expect(hLen.getCalls()).toBe(2);
    const lenReplies = hLen.server.db
      .getTranscriptTail('main', undefined, 20)
      .entries.filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
    expect(lenReplies).toEqual(['已处理完成。']);
  });

  it('delivers plain-text conclusion after substantive work post-SendToUser (issue #14 parity), suppresses same-step pre-tool text, deduplicates, and honors end_turn', async () => {
    // 1. Issue #14 parity
    const h14 = await setupMockServer((_body, callIdx) => {
      if (callIdx === 1) {
        return [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'tc-prog-1',
                      type: 'function',
                      function: { name: 'SendToUser', arguments: JSON.stringify({ content: '收到，我去查一下' }) },
                    },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ];
      }
      if (callIdx === 2) {
        return [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'tc-list-1',
                      type: 'function',
                      function: { name: 'ListAgents', arguments: '{}' },
                    },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ];
      }
      return [{ choices: [{ delta: { content: '查完了。' }, finish_reason: 'stop' }] }];
    });
    await h14.client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: '查一下列表' });
    await h14.server.kernel.drainAgent('main');
    const r14 = h14.server.db
      .getTranscriptTail('main', undefined, 30)
      .entries.filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
    expect(r14).toEqual(['收到，我去查一下', '查完了。']);

    // 2. Same-step SendToUser suppresses pre-tool streamed text
    const hSame = await setupMockServer((_body, callIdx) => {
      if (callIdx === 1) {
        return [
          { choices: [{ delta: { content: 'Let me send this reply now to the user properly.' }, finish_reason: null }] },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'tc-same-1',
                      type: 'function',
                      function: { name: 'SendToUser', arguments: JSON.stringify({ content: '正式回复' }) },
                    },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ];
      }
      return [{ choices: [{ delta: {}, finish_reason: 'stop' }] }];
    });
    await fetch(`${hSame.server.url}/local/settings`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${hSame.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ streamingReplies: true }),
    });
    await hSame.client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: '发送' });
    await hSame.server.kernel.drainAgent('main');
    const rSame = hSame.server.db
      .getTranscriptTail('main', undefined, 20)
      .entries.filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
    expect(rSame).toEqual(['正式回复']);

    // 3. end_turn: true stops turn after 1 LLM call
    const hEnd = await setupMockServer(() => [
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'tc-end-1',
                  type: 'function',
                  function: { name: 'SendToUser', arguments: JSON.stringify({ content: '搞定了', end_turn: true }) },
                },
              ],
            },
          },
        ],
      },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ]);
    await hEnd.client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: '搞定' });
    await hEnd.server.kernel.drainAgent('main');
    expect(hEnd.getCalls()).toBe(1);
    const rEnd = hEnd.server.db
      .getTranscriptTail('main', undefined, 20)
      .entries.filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
    expect(rEnd).toEqual(['搞定了']);

    // 4. alreadySentThisTurn deduplication after substantive work
    const hDedup = await setupMockServer((_body, callIdx) => {
      if (callIdx === 1) {
        return [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'tc-dd-1',
                      type: 'function',
                      function: { name: 'SendToUser', arguments: JSON.stringify({ content: '结果如下' }) },
                    },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ];
      }
      if (callIdx === 2) {
        return [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'tc-dd-2', type: 'function', function: { name: 'ListAgents', arguments: '{}' } },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ];
      }
      return [{ choices: [{ delta: { content: '结果如下' }, finish_reason: 'stop' }] }];
    });
    await hDedup.client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: '汇报' });
    await hDedup.server.kernel.drainAgent('main');
    const rDedup = hDedup.server.db
      .getTranscriptTail('main', undefined, 20)
      .entries.filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
    expect(rDedup).toEqual(['结果如下']);
  });

  it('hardens openai-chat, anthropic, and openai-responses adapters against reasoning leaks and default-effort 4096 caps', async () => {
    const collect = async (it: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> => {
      const out: StreamEvent[] = [];
      for await (const e of it) out.push(e);
      return out;
    };

    // OpenAI Chat: reasoning_text, Gemini thought: true, redacted_thinking
    const chatFetch = async () =>
      new Response(
        [
          { choices: [{ delta: { reasoning_text: 'Cursor reasoning. ' } }] },
          {
            choices: [
              {
                delta: {
                  content: [
                    { type: 'text', text: 'Gemini internal thought. ', thought: true },
                    { type: 'redacted_thinking', content: 'Redacted. ' },
                    { type: 'text', text: 'Visible chat answer.' },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'stop' }] },
        ]
          .map((f) => `data: ${JSON.stringify(f)}\n\n`)
          .join('') + 'data: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    const chatProvider = createOpenAiChatProvider(
      { id: 'p-chat', name: 'Chat', apiFormat: 'openai', baseUrl: 'http://mock/v1', apiKey: 'sk-test' },
      chatFetch as typeof fetch,
    );
    const chatEvents = await collect(
      chatProvider.stream({ model: 'gemini-2.5-pro', messages: [{ role: 'user', content: 'hi' }] }),
    );
    expect(chatEvents.filter((e) => e.type === 'text').map((e) => e.delta).join('')).toBe('Visible chat answer.');
    expect(chatEvents.filter((e) => e.type === 'reasoning').map((e) => e.delta).join('')).toBe(
      'Cursor reasoning. Gemini internal thought. Redacted. ',
    );

    // Anthropic: claude-sonnet-4-6 default effort uses adaptive thinking & max_tokens: 64000; isolates thought/reasoning blocks & <think>
    let anthBody: Record<string, unknown> = {};
    const anthFetch = async (_url: string, init: RequestInit) => {
      anthBody = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
      const sse =
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thought","thought":"Proxy thought"}}\n\n' +
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n' +
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"reasoning_delta","reasoning":"More hidden"}}\n\n' +
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"<think>In text</think>Anthropic answer"}}\n\n' +
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n' +
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":10,"output_tokens":5}}\n\n' +
        'event: message_stop\ndata: {"type":"message_stop"}\n\n';
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    const anthProvider = createAnthropicProvider(
      { id: 'p-anth', name: 'Anth', apiFormat: 'anthropic', baseUrl: 'http://mock/v1', apiKey: 'sk-ant' },
      anthFetch as typeof fetch,
    );
    const anthEvents = await collect(
      anthProvider.stream({
        model: 'claude-sonnet-4-6',
        effort: 'default',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    );
    expect(anthBody.max_tokens).toBe(64_000);
    expect(anthBody.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(anthBody.output_config).toBeUndefined();
    expect(anthEvents.filter((e) => e.type === 'text').map((e) => e.delta).join('')).toBe('Anthropic answer');
    expect(anthEvents.filter((e) => e.type === 'reasoning').map((e) => e.delta).join('')).toContain('Proxy thought');
    expect(anthEvents.filter((e) => e.type === 'reasoning').map((e) => e.delta).join('')).toContain('In text');

    // OpenAI Responses: commentary phase + reasoning item + response.reasoning.delta + <think> in final_answer
    const respFetch = async () => {
      const sse =
        'event: response.reasoning.delta\ndata: {"type":"response.reasoning.delta","output_index":0,"item_id":"rs_1","delta":"R1 "}\n\n' +
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":1,"item":{"id":"msg_c","type":"message","phase":"commentary"}}\n\n' +
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":1,"item_id":"msg_c","delta":"Commentary hidden "}\n\n' +
        'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":1,"item":{"id":"msg_c","type":"message","phase":"commentary"}}\n\n' +
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":2,"item":{"id":"msg_f","type":"message","phase":"final_answer"}}\n\n' +
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":2,"item_id":"msg_f","delta":"<think>Draft</think>Final Responses Answer"}\n\n' +
        'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":2,"item":{"id":"msg_f","type":"message","phase":"final_answer"}}\n\n' +
        'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","model":"gpt-5"}}\n\n';
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    const respProvider = createOpenAiResponsesProvider(
      { id: 'p-resp', name: 'Resp', apiFormat: 'openai-responses', baseUrl: 'http://mock/v1', apiKey: 'sk-resp' },
      respFetch as typeof fetch,
    );
    const respEvents = await collect(
      respProvider.stream({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }),
    );
    expect(respEvents.filter((e) => e.type === 'text').map((e) => e.delta).join('')).toBe('Final Responses Answer');
    const respReasoning = respEvents.filter((e) => e.type === 'reasoning').map((e) => e.delta).join('');
    expect(respReasoning).toContain('R1 ');
    expect(respReasoning).toContain('Commentary hidden ');
    expect(respReasoning).toContain('Draft');
  });

  it('sanitizes historical leaked <think> tags on DB transcript reads and sidebar previews', async () => {
    const h = await setupMockServer(() => [
      { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] },
    ]);
    h.server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'sm-legacy-think',
      message: { type: 'text', content: '<think>secret historical thought</think>\nVisible historical reply' },
      timestampMs: Date.now(),
    });

    const summary = h.server.db.toAgentSummary(h.server.db.getAgentRecord('main')!, false);
    expect(summary.lastMessagePreview).toBe('Visible historical reply');
    const tail = h.server.db.getTranscriptTail('main', undefined, 10).entries;
    const msg = tail.find((e) => e.id === 'sm-legacy-think') as { message: { content: string } };
    expect(msg.message.content).toBe('Visible historical reply');
    const win = h.server.db.getTranscriptWindowForDisplay('main', undefined, 10).entries;
    const winMsg = win.find((e) => e.id === 'sm-legacy-think') as { message: { content: string } };
    expect(winMsg.message.content).toBe('Visible historical reply');
  });
});
