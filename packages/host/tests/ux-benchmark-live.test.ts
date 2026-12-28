import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startRecordingProxy } from '../benchmarks/mock-llm-server.js';
import { PRODUCT_POLISH_CASES } from '../benchmarks/cases/product-polish.js';
import { INTERJECTION_DUAL_BRAIN_CASES } from '../benchmarks/cases/interjection-dual-brain.js';
import type { BenchCaseContext } from '../benchmarks/types.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function loopbackProxy(handle: http.RequestListener) {
  const upstream = http.createServer(handle);
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });
  const { port } = upstream.address() as { port: number };
  const proxy = await startRecordingProxy(`http://127.0.0.1:${port}/api/v1`);
  cleanups.push(proxy.close);
  return proxy;
}

const request = {
  method: 'POST',
  body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }], stream: true }),
};
const data = (json: unknown) => `data: ${JSON.stringify(json)}\r\n\r\n`;

describe('live benchmark measurement', () => {
  it('times the first visible token and keeps one successful wire record on post-DONE disconnect', async () => {
    const prefix =
      data({ choices: [{ delta: { role: 'assistant', content: '' } }] }) +
      data({ choices: [{ delta: { reasoning_content: 'hidden', content: ' ' } }] }) +
      data({ choices: [{ delta: { content: '<think>hidden' } }] }) +
      data({ choices: [{ delta: { content: '</think>' } }] });
    const answer = data({ choices: [{ delta: { content: '你好' } }] });
    const trailer = data({ usage: { prompt_tokens: 13, prompt_cache_hit_tokens: 7 } }) + 'data: [DONE]\r\n\r\n';
    let serverResponse!: http.ServerResponse;
    const proxy = await loopbackProxy((_req, res) => {
      serverResponse = res;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(prefix + answer.slice(0, 12));
    });
    const response = await fetch(`${proxy.url}/chat/completions`, request);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let received = '';
    async function readUntil(expected: string) {
      while (!received.includes(expected)) {
        const next = await reader.read();
        if (next.done) throw new Error('unexpected EOF');
        received += decoder.decode(next.value, { stream: true });
      }
    }
    await readUntil(prefix);
    expect(proxy.tracker.records[0]?.providerTtftMs).toBeUndefined();
    expect(proxy.tracker.records[0]?.injectedTtftDelayMs).toBe(0);
    await sleep(25);
    serverResponse.write(answer.slice(12));
    await readUntil(answer);
    const ttft = proxy.tracker.records[0]!.injectedTtftDelayMs;
    expect(ttft).toBeGreaterThanOrEqual(20);
    serverResponse.write(trailer);
    await readUntil(trailer);
    expect(received).toBe(prefix + answer + trailer);
    await reader.cancel();
    await vi.waitFor(() => expect(proxy.tracker.records[0]?.latencyMs).toBeGreaterThan(0));
    expect(proxy.tracker.records).toHaveLength(1);
    expect(proxy.tracker.records[0]).toMatchObject({
      statusCode: 200, injectedTtftDelayMs: ttft, providerTtftMs: ttft, providerPromptTokens: 13, providerCachedTokens: 7,
    });
  });

  it.each([
    ['responses', { type: 'response.output_text.delta', delta: 'hello' }, { type: 'response.completed' }],
    ['messages', { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello' } }, { type: 'message_stop' }],
  ] as const)('recognizes %s visible text', async (route, delta, end) => {
    const proxy = await loopbackProxy(async (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(data({ type: 'response.reasoning_text.delta', delta: 'hidden' }));
      await sleep(25);
      res.end(data(delta) + data(end));
    });
    await (await fetch(`${proxy.url}/${route}`, request)).text();
    expect(proxy.tracker.records[0]!.injectedTtftDelayMs).toBeGreaterThanOrEqual(20);
  });

  it('rolls back one failed record on a genuine upstream drop before DONE', async () => {
    let drop = true;
    const proxy = await loopbackProxy(async (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(data({ choices: [{ delta: { content: 'partial' } }] }));
      if (drop) {
        drop = false;
        await sleep(25);
        res.destroy();
      } else {
        res.end('data: [DONE]\n\n');
      }
    });
    for (let i = 0; i < 2; i++) await (await fetch(`${proxy.url}/chat/completions`, request)).text();
    expect(proxy.tracker.records.map((r) => [r.statusCode, r.breakReason])).toEqual([
      [502, 'cold_start'], [200, 'cold_start'],
    ]);
  });

  it('checks only successful load_skill results joined by toolCallId against the settings contract', async () => {
    const settings = PRODUCT_POLISH_CASES.find((spec) => spec.id === 'product-settings-links')!;
    const links = 'models usage appearance suggestions proactive computers connectors autoreview diagnostics updates about account'
      .split(' ').map((section) => 'rokbot://app/v1/settings/' + section);
    const content = [...links, 'rokbot://app/v1/panel/*', 'settings?id=*'].join('\n');
    const run = (toolCallId: string, isError = false) => settings.run({
      tier: 'live',
      getWireRequests: () => [{ rawSystemPrompt: '## RokBot app UI & settings links\nrokbot-app-ui' }],
      recordTurnSnapshot: () => {},
      sendPrompt: async () => ({
        toolsCalled: ['load_skill', 'box_exec'],
        assistantText: links.slice(0, 4).join(' ') + ' 记忆',
        newEntries: [
          { kind: 'tool-call', name: 'load_skill', toolCallId: 'skill' },
          { kind: 'tool-call', name: 'box_exec', toolCallId: 'other' },
          { kind: 'tool-result', toolCallId, output: { content }, isError },
        ],
      }),
    } as unknown as BenchCaseContext);
    expect((await run('skill')).passed).toBe(true);
    expect((await run('other')).passed).toBe(false);
    expect((await run('skill', true)).passed).toBe(false);
  });
});

describe('interjection benchmark gates', () => {
  it.each(['interject-append-context', 'rapid-triple-interjection'])(
    'fails %s on duplicates or leaked plumbing even if the task succeeded',
    async (id) => {
      const spec = INTERJECTION_DUAL_BRAIN_CASES.find((c) => c.id === id)!;
      const workspaceDir = fs.mkdtempSync(path.resolve('.bench-gates-'));
      vi.useFakeTimers();
      try {
        fs.writeFileSync(path.join(workspaceDir, 'app.json'), JSON.stringify({ version: '2.0.0', env: 'production' }));
        const assistantMessages = id === 'interject-append-context'
          ? ['已更新', '已更新']
          : ['正在执行', 'TRIPLE_TASK_DONE MARK_TRIPLE_OK 派单给子代理'];
        const result = spec.run({
          tier: 'live',
          workspaceDir,
          getTranscriptTail: async () => [],
          firePromptAsync: async () => {},
          waitForAgentSettle: async () => ({
            assistantMessages,
            assistantText: assistantMessages.join('\n'),
            duplicateAssistantCount: id === 'interject-append-context' ? 1 : 0,
            timedOut: false, firstTokenAtMs: null, newEntries: [],
          }),
          recordTurnSnapshot: () => {},
          inspectAgent: async () => ({ isRunning: false }),
          getWireRequests: () => [],
        } as unknown as BenchCaseContext);
        await vi.runAllTimersAsync();
        expect(await result).toMatchObject({ passed: false, correctnessScore: 100 });
      } finally {
        vi.useRealTimers();
        fs.rmSync(workspaceDir, { recursive: true, force: true });
      }
    },
  );
});
