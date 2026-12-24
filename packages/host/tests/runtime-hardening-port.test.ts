import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyAutoReviewAction,
  parseAutoReviewJson,
  ReviewOutputError,
  rokbotCardText,
} from '../src/kernel/auto-review.js';
import {
  OMITTED_PAGE_STATE_NOTE,
  OMITTED_TOOL_RESULT_MARKER,
  pruneHistoricalToolResults,
} from '../src/kernel/context-pruning.js';
import {
  awaitToolCallTurn,
  ContextCacheTracker,
  estimateImageTokens,
  isContainedModelRejection,
  OMITTED_IMAGE_NOTE,
  promisesLaterReport,
  pruneHistoricalImages,
  readImageDimensions,
  rebuildPaysOff,
  recordToolCallOrder,
  resetToolCallOrder,
  resetToolHints,
  registerToolHints,
  schedulesFutureWork,
  TOOL_SCREENSHOT_OBSERVATION_PREFIX,
  ToolExecutionJournal,
} from '../src/kernel/engine/index.js';
import {
  clampSupportedEffort,
  claudeTraits,
  createAnthropicProvider,
  createOpenAiChatProvider,
  createOpenAiResponsesProvider,
  createProviderAdaptationState,
  deleteJsonPath,
  extractProviderContextWindow,
  extractProviderEfforts,
  isInputTokenLimitError,
  isQuotaExhaustedError,
  isReplayRejectedError,
  normalizeModelId,
  parseContextLimitDetailsFromError,
  parseRetryAfterMs,
  parseSse,
  ProviderError,
  redactApiKey,
  referenceContextWindow,
  rejectedOptionalParam,
  summaryThresholdFor,
  type ChatMessage,
  type StreamEvent,
} from '../src/kernel/providers/index.js';
import { ModelRouter } from '../src/kernel/router.js';
import {
  BackgroundWorkWatchdog,
  describeInterruptedWork,
  PendingWorkLedger,
} from '../src/kernel/turn-continuity.js';
import { HostDatabase } from '../src/storage/db.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

interface RecordedReq {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

const servers: http.Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  resetToolCallOrder();
  resetToolHints();
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.close(() => resolve());
        }),
    ),
  );
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function startMockServer(
  handler: (req: RecordedReq, res: http.ServerResponse, attempt: number) => void | Promise<void>,
): Promise<{ baseUrl: string; requests: RecordedReq[] }> {
  const requests: RecordedReq[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const raw = Buffer.concat(chunks).toString('utf8');
    const rec: RecordedReq = {
      url: req.url ?? '/',
      headers: req.headers,
      body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
    };
    requests.push(rec);
    await handler(rec, res, requests.length);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${addr.port}/v1`, requests };
}

function makeDb(): HostDatabase {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-p2-'));
  tempDirs.push(dir);
  return new HostDatabase(dir);
}

async function collect(iter: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

describe('SSE glued frame splitting', () => {
  it('splits glued JSON frames and [DONE] across chunk boundaries', async () => {
    const enc = new TextEncoder();
    const raw = 'data: {"a":1}data: {"b":"x}y"}data: [DONE]\n\n';
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode(raw.slice(0, 17)));
        controller.enqueue(enc.encode(raw.slice(17, 30)));
        controller.enqueue(enc.encode(raw.slice(30)));
        controller.close();
      },
    });
    const events = [];
    for await (const ev of parseSse(stream)) events.push(ev);
    expect(events).toEqual([
      { data: '{"a":1}' },
      { data: '{"b":"x}y"}' },
      { data: '[DONE]' },
    ]);
  });
});

describe('model-errors & model-policy', () => {
  it('parses Retry-After numeric and HTTP-date, redacts keys, and classifies errors accurately', () => {
    expect(parseRetryAfterMs(new Headers({ 'retry-after': '2.5' }))).toBe(2500);
    const futureDate = new Date(Date.now() + 10_000).toUTCString();
    const parsedDate = parseRetryAfterMs(new Headers({ 'retry-after': futureDate }));
    expect(parsedDate).toBeGreaterThan(5_000);
    expect(parsedDate).toBeLessThanOrEqual(11_000);
    expect(parseRetryAfterMs(new Headers({ 'retry-after': '12-34' }))).toBeUndefined();

    expect(redactApiKey('bad key sk-secret-123456 echoed', 'sk-secret-123456')).toBe(
      'bad key [redacted] echoed',
    );
    expect(redactApiKey('short key abc', 'abc')).toBe('short key abc');

    const overflowMsg = 'input exceeds the context window limit: 120000 + 8192 > 128000 tokens';
    expect(isInputTokenLimitError({ status: 400, message: overflowMsg })).toBe(true);
    expect(parseContextLimitDetailsFromError(overflowMsg)).toEqual({
      limit: 128_000,
      reserve: 8_192,
      isComparison: true,
    });
    expect(parseContextLimitDetailsFromError('最大上下文长度为 65,536 tokens')).toEqual({
      limit: 65_536,
      reserve: 0,
      isComparison: false,
    });
    expect(isInputTokenLimitError({ status: 400, message: 'max_output_tokens exceeded 8192 output tokens' })).toBe(false);
    expect(isInputTokenLimitError({ status: 429, message: 'rate limit tokens per minute exceeded' })).toBe(false);

    expect(isQuotaExhaustedError({ status: 402 })).toBe(true);
    expect(isQuotaExhaustedError({ status: 429, code: 'insufficient_quota' })).toBe(true);
    expect(isQuotaExhaustedError({ status: 429, message: 'Rate limit exceeded, retry later' })).toBe(false);
    expect(isQuotaExhaustedError({ status: 400, message: '账户余额已用完' })).toBe(true);

    expect(isReplayRejectedError({ status: 400, code: 'native_thinking_replay_mismatch' })).toBe(true);
    expect(
      rejectedOptionalParam(
        { status: 400, param: 'reasoning.summary', message: 'unsupported' },
        ['reasoning.summary', 'include'],
      ),
    ).toBe('reasoning.summary');
    const body: Record<string, unknown> = { reasoning: { summary: 'auto' }, model: 'o3' };
    deleteJsonPath(body, 'reasoning.summary');
    expect(body).toEqual({ model: 'o3' });
  });

  it('resolves claudeTraits, reserves, effort clamping, and curated reference specs', () => {
    const c46 = claudeTraits('claude-sonnet-4-6');
    expect(c46.adaptive).toBe(true);
    expect(c46.maxOutput).toBe(128_000);
    expect(c46.efforts).toEqual(['low', 'medium', 'high', 'max']);

    const c47 = claudeTraits('claude-opus-4-7');
    expect(c47.efforts).toContain('xhigh');

    const c45 = claudeTraits('claude-sonnet-4-5');
    expect(c45.adaptive).toBe(false);
    expect(c45.budget).toBe(true);

    expect(summaryThresholdFor(200_000, { apiFormat: 'anthropic', model: 'claude-sonnet-4-6' })).toBe(102_000);
    expect(clampSupportedEffort('xhigh', ['none', 'low', 'medium', 'high'])).toBe('high');
    expect(clampSupportedEffort('high', ['none'])).toBe('default');

    expect(normalizeModelId('openrouter/anthropic/claude-sonnet-4-6:thinking')).toBe('claude-sonnet-4-6');
    expect(referenceContextWindow('openrouter/deepseek/deepseek-chat')).toEqual({
      contextWindowTokens: 128_000,
      family: 'deepseek',
    });
    expect(referenceContextWindow('my-custom-finetune-999')).toBeNull();
    expect(extractProviderContextWindow({ top_provider: { context_length: 200_000 } })).toBe(200_000);
    expect(extractProviderEfforts({ supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] })).toEqual([
      'low',
      'high',
    ]);
  });
});

describe('Three-protocol adapter hardening', () => {
  it('OpenAI Chat: swaps max_tokens -> max_completion_tokens, strips rejected reasoning_content, toggles DeepSeek thinking', async () => {
    const { baseUrl, requests } = await startMockServer((req, res, attempt) => {
      if (attempt === 1) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
              param: 'max_tokens',
            },
          }),
        );
        return;
      }
      if (attempt === 2) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { message: 'Unknown parameter reasoning_content', param: 'messages.1.reasoning_content' },
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });

    const provider = createOpenAiChatProvider({
      id: 'p-chat',
      name: 'Chat',
      apiFormat: 'openai',
      baseUrl,
      apiKey: 'sk-chat-key-1234',
    });
    const adaptation = createProviderAdaptationState();
    const events = await collect(
      provider.stream({
        model: 'deepseek-reasoner',
        effort: 'high',
        maxOutputTokens: 256,
        providerAdaptation: adaptation,
        messages: [
          { role: 'user', content: 'hi' },
          {
            role: 'assistant',
            content: '',
            reasoning: 'same-origin thought',
            reasoningOrigin: { apiFormat: 'openai', providerId: 'p-chat', model: 'deepseek-reasoner' },
            toolCalls: [{ id: 'c1', name: 'ping', arguments: {} }],
          },
          { role: 'tool', toolCallId: 'c1', name: 'ping', content: 'pong' },
        ],
      }),
    );

    expect(events.some((e) => e.type === 'text' && e.delta === 'ok')).toBe(true);
    expect(requests).toHaveLength(3);
    expect(requests[0]!.body.thinking).toEqual({ type: 'enabled' });
    expect(requests[0]!.body.max_tokens).toBe(256);
    expect((requests[0]!.body.messages as Record<string, unknown>[])[1]!.reasoning_content).toBe('same-origin thought');
    expect(requests[1]!.body.max_completion_tokens).toBe(256);
    expect(requests[1]!.body.max_tokens).toBeUndefined();
    expect((requests[2]!.body.messages as Record<string, unknown>[])[1]!.reasoning_content).toBeUndefined();
    expect(adaptation.useMaxCompletionTokens).toBe(true);
    expect(adaptation.stripReasoning).toBe(true);
  });

  it('OpenAI Responses: emits encrypted reasoning origin, replays only matching origin, drops rejected reasoning.summary', async () => {
    const { baseUrl, requests } = await startMockServer((_req, res, attempt) => {
      if (attempt === 1) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unknown param', param: 'reasoning.summary' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","output_index":0,"item_id":"rs_1","delta":"Plan"}\n\n');
      res.write('event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"type":"reasoning","id":"rs_1","encrypted_content":"enc_abc","summary":[{"type":"summary_text","text":"Plan"}]}}\n\n');
      res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":1,"delta":"Done"}\n\n');
      res.write('event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","model":"o3","usage":{"input_tokens":10,"output_tokens":5}}}\n\n');
      res.end();
    });

    const provider = createOpenAiResponsesProvider({
      id: 'p-resp',
      name: 'Resp',
      apiFormat: 'openai-responses',
      baseUrl,
      apiKey: 'sk-resp-123456',
    });

    const events = await collect(
      provider.stream({
        model: 'o3',
        effort: 'medium',
        statelessReasoning: true,
        promptCache: true,
        messages: [
          { role: 'system', content: 'Sys' },
          { role: 'user', content: 'Go' },
          {
            role: 'assistant',
            content: 'prev',
            thinkingBlocks: [
              {
                thinking: 'anth',
                signature: 'sig_anth',
                origin: { apiFormat: 'anthropic', providerId: 'p-anth', model: 'claude-sonnet-4-6' },
              },
              {
                thinking: 'o3-prev',
                signature: 'enc_prev',
                origin: { apiFormat: 'openai-responses', providerId: 'p-resp', model: 'o3', itemId: 'rs_0' },
              },
            ],
          },
        ],
      }),
    );

    expect(requests).toHaveLength(2);
    expect(requests[0]!.body.store).toBe(false);
    expect(requests[0]!.body.include).toEqual(['reasoning.encrypted_content']);
    expect(typeof requests[0]!.body.prompt_cache_key).toBe('string');
    const firstInput = requests[0]!.body.input as Record<string, unknown>[];
    expect(firstInput.filter((i) => i.type === 'reasoning')).toHaveLength(1);
    expect(firstInput.find((i) => i.type === 'reasoning')?.encrypted_content).toBe('enc_prev');
    expect((requests[1]!.body.reasoning as Record<string, unknown>).summary).toBeUndefined();
    expect(events.some((e) => e.type === 'reasoning-signature' && e.signature === 'enc_abc' && e.origin?.apiFormat === 'openai-responses')).toBe(true);
  });

  it('Anthropic Messages: adaptive thinking for Claude 4.6, promptCache breakpoints, and thinking replay fallback', async () => {
    const { baseUrl, requests } = await startMockServer((_req, res, attempt) => {
      if (attempt === 1) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'native_thinking_replay_mismatch' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}\n\n');
      res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":20,"output_tokens":5}}\n\n');
      res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      res.end();
    });

    const provider = createAnthropicProvider({
      id: 'p-ant',
      name: 'Anth',
      apiFormat: 'anthropic',
      baseUrl,
      apiKey: 'sk-ant-123456',
    });

    const events = await collect(
      provider.stream({
        model: 'claude-sonnet-4-6',
        effort: 'high',
        promptCache: true,
        tools: [
          { name: 'z_tool', description: 'z', parameters: { b: 2, a: 1 } },
          { name: 'a_tool', description: 'a', parameters: { type: 'object' } },
        ],
        messages: [
          { role: 'system', content: 'Sys' },
          { role: 'user', content: 'Hi' },
          {
            role: 'assistant',
            content: 'Earlier',
            thinkingBlocks: [
              {
                thinking: 'old thought',
                signature: 'sig_old',
                origin: { apiFormat: 'anthropic', providerId: 'p-ant', model: 'claude-sonnet-4-6' },
              },
            ],
          },
          { role: 'user', content: 'Follow up' },
        ],
      }),
    );

    expect(events.some((e) => e.type === 'text' && e.delta === 'Hi')).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.body.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(requests[0]!.body.output_config).toEqual({ effort: 'high' });
    const tools = requests[0]!.body.tools as Array<Record<string, unknown>>;
    expect(tools.map((t) => t.name)).toEqual(['a_tool', 'z_tool']);
    expect(tools[1]!.cache_control).toEqual({ type: 'ephemeral' });
    expect((requests[0]!.body.system as Array<Record<string, unknown>>)[0]!.cache_control).toEqual({ type: 'ephemeral' });
    const retryMsgs = requests[1]!.body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(retryMsgs[1]!.content.some((b) => b.type === 'thinking')).toBe(false);
  });
});

describe('ModelRouter resilience', () => {
  it('learns observed context ceilings, skips shared-key fallbacks on quota exhaustion, and allows fallback after hidden reasoning', async () => {
    const db = makeDb();
    let callLog: string[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      const parsed = JSON.parse(String(init.body ?? '{}')) as { model?: string };
      callLog.push(`${url}:${parsed.model}`);

      if (url.includes('quota-p1')) {
        return new Response(
          JSON.stringify({ error: { code: 'insufficient_quota', message: 'API key quota exhausted' } }),
          { status: 429, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('hidden-rsn')) {
        const sse =
          'data: {"choices":[{"index":0,"delta":{"reasoning_content":"thinking..."}}]}\n\n' +
          'data: {"error":{"message":"upstream hiccup"}}\n\n';
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"fallback-ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    };

    const router = new ModelRouter(db, { fetchImpl: fetchImpl as typeof fetch });
    db.saveModelConfig(
      {
        version: 1,
        providers: [
          { id: 'p1', name: 'P1', apiFormat: 'openai', baseUrl: 'http://quota-p1.local/v1', apiKey: 'sk-shared-key' },
          { id: 'p2', name: 'P2', apiFormat: 'openai', baseUrl: 'http://hidden-rsn.local/v1', apiKey: 'sk-distinct-1' },
          { id: 'p3', name: 'P3', apiFormat: 'openai', baseUrl: 'http://ok-p3.local/v1', apiKey: 'sk-distinct-2' },
        ],
        profiles: [
          { id: 'prof-1', name: 'M1', providerId: 'p1', model: 'm1', contextWindowTokens: 200_000, summaryThresholdTokens: 150_000 },
          { id: 'prof-1b', name: 'M1b', providerId: 'p1', model: 'm1b', contextWindowTokens: 200_000, summaryThresholdTokens: 150_000 },
          { id: 'prof-2', name: 'M2', providerId: 'p2', model: 'm2', contextWindowTokens: 200_000, summaryThresholdTokens: 150_000 },
          { id: 'prof-3', name: 'M3', providerId: 'p3', model: 'm3', contextWindowTokens: 200_000, summaryThresholdTokens: 150_000 },
        ],
        defaultRoute: {
          profileId: 'prof-1',
          effort: 'default',
          fallbacks: [
            { profileId: 'prof-1b', effort: 'default' },
            { profileId: 'prof-2', effort: 'default' },
            { profileId: 'prof-3', effort: 'default' },
          ],
        },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );

    const out: string[] = [];
    for await (const { event } of router.streamWithFallback('ag-1', { messages: [{ role: 'user', content: 'hi' }] })) {
      if (event.type === 'text') out.push(event.delta);
    }
    expect(out.join('')).toBe('fallback-ok');
    // prof-1b shares sk-shared-key with prof-1, so it MUST be skipped; prof-2 emitted only hidden reasoning so fallback to prof-3 succeeds!
    expect(callLog.some((c) => c.includes('m1b'))).toBe(false);
    expect(callLog.some((c) => c.includes('m2'))).toBe(true);
    expect(callLog.some((c) => c.includes('m3'))).toBe(true);

    // Observed ceiling clamps resolveCandidates
    const cand = router.resolveCandidates('ag-1').find((c) => c.profileId === 'prof-3')!;
    router.recordObservedContextCeiling(cand, 'exceeds context limit: 90000 + 8000 > 64000');
    const clamped = router.resolveCandidates('ag-1').find((c) => c.profileId === 'prof-3')!;
    expect(clamped.contextWindowTokens).toBe(64_000);
    expect(clamped.summaryThresholdTokens).toBeLessThan(64_000);
  });
});

describe('Context pruning, image context, cache tracker & reliability helpers', () => {
  it('prunes page-state snapshots and oversized tool results while preserving errors & protected tail', () => {
    registerToolHints('custom_snap', { pruningPolicy: 'ephemeral-snapshot' });
    const big = 'A'.repeat(2000);
    const msgs: ChatMessage[] = [
      { role: 'user', content: 'start' },
      ...Array.from({ length: 6 }, (_, i) => ({
        role: 'tool' as const,
        toolCallId: `s${i}`,
        name: i === 0 ? 'custom_snap' : 'box_screenshot',
        content: `snap-${i}-${big}`,
      })),
      { role: 'tool', toolCallId: 'err1', name: 'box_screenshot', content: `err-${big}`, isError: true },
      { role: 'user', content: 'latest' },
      { role: 'tool', toolCallId: 'tail', name: 'box_screenshot', content: `tail-${big}` },
    ];
    const pruned = pruneHistoricalToolResults(msgs, { pageStateKeep: 2, pageStateBatch: 2, maxChars: 1000, minKeep: 2, batchSize: 2 });
    expect((pruned[1] as { content: string }).content).toBe(OMITTED_PAGE_STATE_NOTE);
    expect((pruned[2] as { content: string }).content).toBe(OMITTED_PAGE_STATE_NOTE);
    // Error result is preserved.
    expect((pruned[7] as { content: string }).content).toContain('err-');
    // Protected tail after last user message is preserved.
    expect((pruned[9] as { content: string }).content).toContain('tail-');

    const bigExec: ChatMessage[] = [
      { role: 'user', content: 'go' },
      ...Array.from({ length: 9 }, (_, i) => ({
        role: 'tool' as const,
        toolCallId: `t${i}`,
        name: 'box_exec',
        content: `HEAD-${i}-${'X'.repeat(9000)}-TAIL-${i}`,
      })),
      { role: 'user', content: 'now' },
    ];
    const prunedExec = pruneHistoricalToolResults(bigExec, { maxChars: 8000, minKeep: 4, batchSize: 4, previewChars: 200 });
    expect((prunedExec[1] as { content: string }).content).toContain(OMITTED_TOOL_RESULT_MARKER);
    expect((prunedExec[1] as { content: string }).content).toContain('HEAD-0-');
    expect((prunedExec[1] as { content: string }).content).toContain('-TAIL-0');
  });

  it('parses PNG/GIF/JPEG headers, estimates image tokens, and evicts stale historical images', () => {
    const png = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.write('IHDR', 12, 'ascii');
    png.writeUInt32BE(1280, 16);
    png.writeUInt32BE(720, 20);
    expect(readImageDimensions(png)).toEqual({ width: 1280, height: 720 });
    expect(estimateImageTokens(png)).toBeGreaterThanOrEqual(1024);

    const gif = Buffer.alloc(10);
    gif.write('GIF89a', 0, 'ascii');
    gif.writeUInt16LE(320, 6);
    gif.writeUInt16LE(240, 8);
    expect(readImageDimensions(gif)).toEqual({ width: 320, height: 240 });

    const msgs: ChatMessage[] = [
      { role: 'user', content: TOOL_SCREENSHOT_OBSERVATION_PREFIX, images: [{ mimeType: 'image/png', base64: 'AA==' }] },
      { role: 'assistant', content: 'step 1' },
      { role: 'assistant', content: 'step 2' },
      { role: 'assistant', content: 'step 3' },
      { role: 'user', content: 'current', images: [{ mimeType: 'image/png', base64: 'BB==' }] },
    ];
    const pruned = pruneHistoricalImages(msgs, { toolStaleTurns: 2 });
    expect((pruned[0] as { content: string; images?: unknown[] }).images).toBeUndefined();
    expect((pruned[0] as { content: string }).content).toContain(OMITTED_IMAGE_NOTE);
    expect((pruned[4] as { images?: unknown[] }).images).toHaveLength(1);
  });

  it('tracks KV prefix cache hits and break-even rebuild decisions', () => {
    const tracker = new ContextCacheTracker({ now: () => 1_000 });
    const prefix = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hello' }];
    expect(tracker.predict({ scope: 's1', prefixMessages: prefix, retentionMs: 60_000 })).toBe('likely-cold');
    expect(tracker.record({ scope: 's1', prefixMessages: prefix, at: 1_000 }, 100)).toEqual({ observedReuse: true });
    expect(tracker.predict({ scope: 's1', prefixMessages: prefix, retentionMs: 60_000 })).toBe('likely-warm');
    expect(rebuildPaysOff({ tokens: 50_000, images: 4 }, { tokens: 10_000, images: 1 }, 50_000, 1)).toBe(true);
    expect(rebuildPaysOff({ tokens: 12_000, images: 1 }, { tokens: 10_000, images: 1 }, 10_000, 1)).toBe(false);
  });

  it('detects EN/ZH unbacked promises and orders messaging tool calls', async () => {
    expect(promisesLaterReport("I'll get back to you once it finishes.")).toBe(true);
    expect(promisesLaterReport('稍后告诉你结果')).toBe(true);
    expect(promisesLaterReport('Here is the complete answer: 42.')).toBe(false);
    expect(schedulesFutureWork(['create_automation'])).toBe(true);
    expect(schedulesFutureWork(['box_exec'])).toBe(false);

    const order: string[] = [];
    recordToolCallOrder([
      { toolCallId: 'm1', toolName: 'message_agent' },
      { toolCallId: 'm2', toolName: 'message_agent' },
    ]);
    const p2 = (async () => {
      const done = await awaitToolCallTurn('m2');
      order.push('m2');
      done();
    })();
    const p1 = (async () => {
      const done = await awaitToolCallTurn('m1');
      await new Promise((r) => setTimeout(r, 20));
      order.push('m1');
      done();
    })();
    await Promise.all([p1, p2]);
    expect(order).toEqual(['m1', 'm2']);
  });

  it('ToolExecutionJournal replays completed calls, resumes deferred, and blocks unknown crash replays', async () => {
    const db = makeDb();
    const j1 = new ToolExecutionJournal(db);
    let runs = 0;
    const first = await j1.run({
      conversationId: 'c1',
      turnId: 't1',
      toolCallId: 'tc1',
      toolName: 'write',
      args: { b: 2, a: 1 },
      execute: async () => {
        runs++;
        return { ok: true };
      },
    });
    expect(first).toEqual({ status: 'executed', value: { ok: true } });

    const j2 = new ToolExecutionJournal(db);
    const replay = await j2.run({
      conversationId: 'c1',
      turnId: 't1',
      toolCallId: 'tc1',
      toolName: 'write',
      args: { a: 1, b: 2 },
      execute: async () => {
        runs++;
        return { ok: false };
      },
    });
    expect(replay).toEqual({ status: 'replayed', value: { ok: true } });
    expect(runs).toBe(1);

    // Deferred pause -> resumed once
    await expect(
      j2.run({
        conversationId: 'c1',
        turnId: 't1',
        toolCallId: 'tc2',
        toolName: 'ask',
        args: {},
        isDeferred: (e) => e instanceof Error && e.message === 'defer',
        execute: async () => {
          throw new Error('defer');
        },
      }),
    ).rejects.toThrow('defer');
    const resumed = await j2.run({
      conversationId: 'c1',
      turnId: 't1',
      toolCallId: 'tc2',
      toolName: 'ask',
      args: {},
      execute: async () => 'answered',
    });
    expect(resumed).toEqual({ status: 'executed', value: 'answered' });

    // Mismatched args on same toolCallId -> unknown
    const mismatch = await j2.run({
      conversationId: 'c1',
      turnId: 't1',
      toolCallId: 'tc1',
      toolName: 'write',
      args: { a: 999 },
      execute: async () => 'bad',
    });
    expect(mismatch.status).toBe('unknown');
  });

  it('auto-review retries once on malformed JSON, normalizes Grok Bot copy, and continuity tracks interrupted work', async () => {
    expect(rokbotCardText('Grok Bot will click “Grok Bot”')).toBe('RokBot will click “Grok Bot”');
    expect(() => parseAutoReviewJson('not json')).toThrow(ReviewOutputError);
    expect(parseAutoReviewJson('{"decision":"allow","reason":"safe"}')).toEqual({
      decision: 'allow',
      reason: 'safe',
    });

    const db = makeDb();
    db.db
      .prepare("INSERT OR REPLACE INTO host_settings (scope, settings_json, updated_at_ms) VALUES ('global', ?, ?)")
      .run(
        JSON.stringify({
          autoReviewInstructions: { isEnabled: true, allowInstructions: ['allow read'], blockInstructions: [] },
        }),
        Date.now(),
      );
    let llmAttempt = 0;
    const router = new ModelRouter(db, {
      fetchImpl: (async () => {
        llmAttempt++;
        const text = llmAttempt === 1 ? 'oops not json' : '{"decision":"allow","reason":"matches rule"}';
        return new Response(
          `data: {"choices":[{"index":0,"delta":{"content":${JSON.stringify(text)}},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }) as typeof fetch,
    });
    db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-rev', name: 'Rev', apiFormat: 'openai', baseUrl: 'http://rev.local/v1', apiKey: 'sk-rev-12345' }],
        profiles: [{ id: 'prof-rev', name: 'RevM', providerId: 'p-rev', model: 'rev-m' }],
        defaultRoute: { profileId: 'prof-rev', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
    const rev = await classifyAutoReviewAction({
      db,
      router,
      agentId: 'main',
      userId: 'global',
      toolName: 'read_file',
      args: { path: '/tmp/a' },
    });
    expect(rev).toEqual({ decision: 'allow', reason: 'matches rule', source: 'llm' });
    expect(llmAttempt).toBe(2);

    // PendingWorkLedger + BackgroundWorkWatchdog
    const l1 = new PendingWorkLedger(db, 'boot-1');
    l1.beginTurn('main', 'turn-x', 'deploy app', 1_000);
    l1.armSubagent('main', 'sub-x', { title: 'scan logs' }, 1_000);
    const stalled: string[] = [];
    const wd = new BackgroundWorkWatchdog(l1, (e) => stalled.push(e.workId), { stallMs: 1000, tickMs: 5000 });
    expect(wd.tick(5_000)).toBe(1);
    expect(stalled).toEqual(['sub-x']);

    const l2 = new PendingWorkLedger(db, 'boot-2');
    const prev = l2.collectPreviousBootInterrupted(6_000);
    expect(prev).toHaveLength(2);
    expect(describeInterruptedWork(prev[0]!.entry, { type: prev[0]!.noticeType }, 6_000)).toContain('Host restart');

    // Rejection guard
    expect(isContainedModelRejection(new ProviderError('boom', 500, true))).toBe(true);
    expect(isContainedModelRejection(new Error('unrelated bug'))).toBe(false);
  });
});
