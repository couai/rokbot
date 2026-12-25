import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostHttpClient, normaliseTranscript } from '@rokbot/protocol';
import { LeadingThinkTagSplitter } from '../src/kernel/providers/think-tag-filter.js';
import {
  formatCardAssistantPrompt,
  formatFormSubmissionPrompt,
  formatWidgetSelectionPrompt,
} from '../src/kernel/widget-selection.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { uuid } from '../src/util/ids.js';

describe('widget/form selection follow-up prompt & reasoning isolation', () => {
  const cleanups: Array<{ server?: HostServer; httpServer?: http.Server; dir?: string }> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const c = cleanups.pop()!;
      if (c.server) await c.server.stop();
      if (c.httpServer) await new Promise<void>((r) => c.httpServer!.close(() => r()));
      if (c.dir) fs.rmSync(c.dir, { recursive: true, force: true });
    }
  });

  it('formats widget assistant prompt and Chinese label(value) selection summaries', () => {
    const card = {
      prompt: '两个分支的改动怎么处理？',
      options: [
        { label: '都保留在 main', value: 'keep', description: '不回滚任何改动' },
        { label: '回滚其中一个', value: 'revert' },
        { label: '方案 A' },
      ],
    };

    const assistantText = formatCardAssistantPrompt(card);
    expect(assistantText).toContain('[Choice prompt] 两个分支的改动怎么处理？');
    expect(assistantText).toContain('- 都保留在 main（keep）：不回滚任何改动');
    expect(assistantText).toContain('- 回滚其中一个（revert）');

    expect(formatWidgetSelectionPrompt(card, 'keep')).toBe('用户在卡片上选择了：都保留在 main（keep）');
    expect(formatWidgetSelectionPrompt(card, '方案 A')).toBe('用户在卡片上选择了：方案 A');
    expect(formatWidgetSelectionPrompt(card, '自定义输入')).toBe('用户在卡片上选择了：自定义输入');
    expect(
      formatWidgetSelectionPrompt({ ...card, multiSelect: true }, 'keep\n方案 A'),
    ).toBe('用户在卡片上选择了：都保留在 main（keep）、方案 A');
    expect(
      formatWidgetSelectionPrompt(card, { selected: ['keep', 'custom-x'] }),
    ).toBe('用户在卡片上选择了：都保留在 main（keep）、custom-x');

    const stepCard = {
      prompt: 'Trip',
      steps: [
        { prompt: 'Where?', options: [{ label: '罗马', value: 'rome' }, { label: '巴黎', value: 'paris' }] },
        { prompt: 'When?', options: [{ label: '六月', value: 'june' }] },
      ],
    };
    expect(formatWidgetSelectionPrompt(stepCard, 'Where?\nrome\n\nWhen?\njune')).toBe(
      '用户在卡片上选择了：步骤 1（Where?）：罗马（rome）；步骤 2（When?）：六月（june）',
    );

    const formCard = {
      title: '发布确认',
      fields: [
        {
          id: 'strategy',
          label: '合并策略',
          options: [
            { label: '都保留在 main', value: 'keep' },
            { label: '回滚', value: 'revert' },
          ],
        },
        { id: 'note', label: '备注' },
      ],
    };
    expect(formatFormSubmissionPrompt(formCard, { strategy: 'keep', note: '先试用' })).toBe(
      '用户在表单卡片上提交了：合并策略（strategy）：都保留在 main（keep）；备注（note）：先试用',
    );
  });

  it('splits leading <think>/<thought> tags across arbitrary chunks without leaking into text', () => {
    const splitter = new LeadingThinkTagSplitter();
    const events = [
      ...splitter.push('  \n<thi'),
      ...splitter.push('nk>internal draft '),
      ...splitter.push('should stay hidden</th'),
      ...splitter.push('ink>\n\n正式回复：'),
      ...splitter.push('<keep-literal>ok</keep-literal>'),
      ...splitter.finish(),
    ];

    const reasoning = events.filter((e) => e.type === 'reasoning').map((e) => e.delta).join('');
    const text = events.filter((e) => e.type === 'text').map((e) => e.delta).join('');
    expect(reasoning).toBe('internal draft should stay hidden');
    expect(text).toBe('正式回复：<keep-literal>ok</keep-literal>');

    const unclosed = new LeadingThinkTagSplitter();
    const unclosedEvents = [
      ...unclosed.push('<thought>only internal reasoning'),
      ...unclosed.finish(),
    ];
    expect(unclosedEvents.filter((e) => e.type === 'text')).toEqual([]);
    expect(unclosedEvents.filter((e) => e.type === 'reasoning').map((e) => e.delta).join('')).toBe(
      'only internal reasoning',
    );

    const normal = new LeadingThinkTagSplitter();
    const normalEvents = [...normal.push('<p>hello</p>'), ...normal.finish()];
    expect(normalEvents.filter((e) => e.type === 'reasoning')).toEqual([]);
    expect(normalEvents.filter((e) => e.type === 'text').map((e) => e.delta).join('')).toBe('<p>hello</p>');
  });

  it('sends Chinese label(value) context to follow-up turn after respondToWidget and keeps reasoning out of send-message', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-widget-followup-'));
    cleanups.push({ dir });

    let llmCalls = 0;
    let secondTurnMessages: Array<{ role: string; content: unknown }> = [];

    const mockUpstream = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          llmCalls += 1;
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            messages: Array<{ role: string; content: unknown }>;
          };
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          if (llmCalls === 1) {
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: 'tc-widget-zh',
                          type: 'function',
                          function: {
                            name: 'emit_widget',
                            arguments: JSON.stringify({
                              prompt: '检测到两个分支都有改动，怎么处理？',
                              options: [
                                { label: '都保留在 main', value: 'keep', description: '保持当前合并状态' },
                                { label: '回滚其中一个', value: 'revert' },
                              ],
                            }),
                          },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              })}\n\n`,
            );
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
          } else {
            secondTurnMessages = body.messages;
            // Simulate a model emitting both reasoning_content AND a leading <think> block in content
            res.write(
              `data: ${JSON.stringify({
                choices: [{ delta: { reasoning_content: 'Internal reasoning channel draft. ' }, finish_reason: null }],
              })}\n\n`,
            );
            res.write(
              `data: ${JSON.stringify({
                choices: [{ delta: { content: '<think>Perhaps we should keep both.\n</think>\n' }, finish_reason: null }],
              })}\n\n`,
            );
            res.write(
              `data: ${JSON.stringify({
                choices: [{ delta: { content: '好的，已按你的选择保留在 main。' }, finish_reason: null }],
              })}\n\n`,
            );
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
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
      { deviceName: 'Desktop', platform: 'desktop', clientDeviceId: 'w-1', password: 'password123' },
      server.url,
    );
    const client = new HostHttpClient({ baseUrl: server.url, token: paired.token });

    // Enable streaming replies to verify streaming bubble also never gets <think> / reasoning_content
    await fetch(`${server.url}/local/settings`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${paired.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ streamingReplies: true }),
    });

    await fetch(`${server.url}/local/model`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${paired.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test' }],
        profiles: [{ id: 'prof-mock', name: 'Mock', providerId: 'p-mock', model: 'gpt-mock' }],
        defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      }),
    });

    await client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: '检查一下当前分支状态' });
    await server.kernel.drainAgent('main');

    const tail1 = (await client.getAgentTranscriptTail({ id: 'main' })).entries;
    const norm1 = normaliseTranscript(tail1);
    const widgetCard = norm1.find((e) => e.kind === 'form') as { id: string };
    expect(widgetCard).toBeTruthy();

    await client.request('POST', '/api/respondToWidget', {
      body: { agentId: 'main', entryId: widgetCard.id, value: 'keep' },
    });
    await server.kernel.drainAgent('main');

    expect(llmCalls).toBe(2);

    const cardAssistantMsg = secondTurnMessages.find(
      (m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.includes('[Choice prompt]'),
    );
    expect(cardAssistantMsg?.content).toContain('检测到两个分支都有改动，怎么处理？');
    expect(cardAssistantMsg?.content).toContain('都保留在 main（keep）');

    const selectionUserMsg = secondTurnMessages[secondTurnMessages.length - 1];
    expect(selectionUserMsg?.role).toBe('user');
    expect(selectionUserMsg?.content).toBe('用户在卡片上选择了：都保留在 main（keep）');

    const tail2 = (await client.getAgentTranscriptTail({ id: 'main' })).entries;
    const replies = tail2.filter(
      (e) =>
        e.kind === 'send-message' &&
        (e as { message?: { type?: string } }).message?.type === 'text',
    ) as Array<{ message: { content: string } }>;
    expect(replies).toHaveLength(1);
    expect(replies[0]!.message.content).toBe('好的，已按你的选择保留在 main。');
    expect(replies[0]!.message.content).not.toContain('Internal reasoning');
    expect(replies[0]!.message.content).not.toContain('Perhaps we should keep both');
    expect(replies[0]!.message.content).not.toContain('<think>');
  });

  it('sends Chinese field/option summary to follow-up turn after submitUserForm', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-form-followup-'));
    cleanups.push({ dir });

    let llmCalls = 0;
    let secondTurnMessages: Array<{ role: string; content: unknown }> = [];

    const mockUpstream = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          llmCalls += 1;
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            messages: Array<{ role: string; content: unknown }>;
          };
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          if (llmCalls === 1) {
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: 'tc-form-zh',
                          type: 'function',
                          function: {
                            name: 'emit_user_form',
                            arguments: JSON.stringify({
                              title: '分支处理确认',
                              prompt: '请选择处理方式',
                              fields: [
                                {
                                  id: 'action',
                                  label: '处理方式',
                                  type: 'select',
                                  options: [
                                    { label: '都保留在 main', value: 'keep' },
                                    { label: '回滚', value: 'revert' },
                                  ],
                                },
                              ],
                            }),
                          },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              })}\n\n`,
            );
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
          } else {
            secondTurnMessages = body.messages;
            res.write(
              `data: ${JSON.stringify({
                choices: [{ delta: { content: '收到，已按表单选择继续。' }, finish_reason: null }],
              })}\n\n`,
            );
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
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
      { deviceName: 'Desktop', platform: 'desktop', clientDeviceId: 'f-1', password: 'password123' },
      server.url,
    );
    const client = new HostHttpClient({ baseUrl: server.url, token: paired.token });

    await fetch(`${server.url}/local/model`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${paired.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test' }],
        profiles: [{ id: 'prof-mock', name: 'Mock', providerId: 'p-mock', model: 'gpt-mock' }],
        defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      }),
    });

    await client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: '给我个表单确认' });
    await server.kernel.drainAgent('main');

    const tail1 = (await client.getAgentTranscriptTail({ id: 'main' })).entries;
    const formCard = normaliseTranscript(tail1).find((e) => e.kind === 'form') as { id: string };
    expect(formCard).toBeTruthy();

    await client.request('POST', '/api/submitUserForm', {
      body: { agentId: 'main', entryId: formCard.id, values: { action: 'keep' } },
    });
    await server.kernel.drainAgent('main');

    expect(llmCalls).toBe(2);
    const lastUserMsg = secondTurnMessages[secondTurnMessages.length - 1];
    expect(lastUserMsg?.role).toBe('user');
    expect(lastUserMsg?.content).toBe('用户在表单卡片上提交了：处理方式（action）：都保留在 main（keep）');
  });
});
