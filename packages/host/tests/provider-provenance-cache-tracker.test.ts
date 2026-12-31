import { describe, expect, it } from 'vitest';
import { ContextCacheTracker, messageDigest } from '../src/kernel/engine/context-cache-tracker.js';
import { createAnthropicProvider } from '../src/kernel/providers/anthropic.js';
import { createOpenAiChatProvider } from '../src/kernel/providers/openai-chat.js';
import { createOpenAiResponsesProvider } from '../src/kernel/providers/openai-responses.js';
import { parseSse } from '../src/kernel/providers/sse-lines.js';
import { ProviderError, type ChatMessage, type FetchLike, type StreamEvent } from '../src/kernel/providers/types.js';

function sseResponse(frames: string[]): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(enc.encode(frame));
      }
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function collect(iter: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const ev of iter) events.push(ev);
  return events;
}

describe('KV cache tracker soundness and long-conversation performance', () => {
  it('invalidates messageDigest on scalar flags and deeply nested mutable fields', () => {
    const sysMsg: ChatMessage = { role: 'system', content: 'System prompt', cachePrefixLength: 6 };
    const dSys0 = messageDigest(sysMsg);
    sysMsg.cachePrefixLength = 13;
    const dSys1 = messageDigest(sysMsg);
    expect(dSys1).not.toBe(dSys0);
    sysMsg.volatileTail = true;
    const dSys2 = messageDigest(sysMsg);
    expect(dSys2).not.toBe(dSys1);
    delete sysMsg.volatileTail;
    expect(messageDigest(sysMsg)).toBe(dSys1);

    const userMsg: ChatMessage = { role: 'user', content: 'Continue' };
    const dUser0 = messageDigest(userMsg);
    userMsg.turnContinuation = true;
    const dUser1 = messageDigest(userMsg);
    expect(dUser1).not.toBe(dUser0);
    delete userMsg.turnContinuation;
    expect(messageDigest(userMsg)).toBe(dUser0);

    const assistantMsg: ChatMessage = {
      role: 'assistant',
      content: 'Working',
      reasoning: 'step 1',
      reasoningOrigin: { apiFormat: 'anthropic', providerId: 'anth', model: 'claude-sonnet-4-6' },
      thinkingBlocks: [
        {
          thinking: 'private thought',
          signature: 'sig-1',
          origin: { apiFormat: 'anthropic', providerId: 'anth', model: 'claude-sonnet-4-6' },
        },
      ],
      toolCalls: [
        {
          id: 'tc-1',
          name: 'edit_file',
          arguments: { path: '/tmp/a.ts', edits: [{ line: 1, text: 'old' }] },
          extraContent: { google: { thought_signature: 'ts-1' } },
        },
      ],
    };

    const dAst0 = messageDigest(assistantMsg);
    (assistantMsg.toolCalls![0]!.arguments.edits as Array<{ line: number; text: string }>)[0]!.text = 'new';
    const dAst1 = messageDigest(assistantMsg);
    expect(dAst1).not.toBe(dAst0);

    assistantMsg.toolCalls![0]!.extraContent!.google = { thought_signature: 'ts-2' };
    const dAst2 = messageDigest(assistantMsg);
    expect(dAst2).not.toBe(dAst1);

    assistantMsg.thinkingBlocks![0]!.thinking = 'mutated thought';
    const dAst3 = messageDigest(assistantMsg);
    expect(dAst3).not.toBe(dAst2);

    assistantMsg.thinkingBlocks![0]!.origin!.model = 'claude-opus-4-6';
    const dAst4 = messageDigest(assistantMsg);
    expect(dAst4).not.toBe(dAst3);

    assistantMsg.reasoningOrigin!.providerId = 'other-provider';
    const dAst5 = messageDigest(assistantMsg);
    expect(dAst5).not.toBe(dAst4);

    assistantMsg.thinkingBlocks!.push({ thinking: '', redactedData: 'opaque' });
    expect(messageDigest(assistantMsg)).not.toBe(dAst5);

    const imgUser: ChatMessage = {
      role: 'user',
      content: 'Look',
      images: [{ mimeType: 'image/png', base64: 'AAAA' }],
    };
    const dImg0 = messageDigest(imgUser);
    imgUser.images![0]!.base64 = 'AAAB';
    expect(messageDigest(imgUser)).not.toBe(dImg0);

    // Even if a caller puts a mutable object into a normally scalar field, mutations must never be missed.
    const tricky = { role: 'tool', toolCallId: 't1', name: 'read', content: 'ok', isError: { flag: false } };
    const dTricky0 = messageDigest(tricky);
    tricky.isError.flag = true;
    expect(messageDigest(tricky)).not.toBe(dTricky0);
  });

  it('produces deterministic canonical digests across object key order and undefined properties', () => {
    const a = {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: '1', name: 'fn', arguments: { z: 2, a: 1, nested: { b: true, a: 'x', skip: undefined } } }],
    };
    const b = {
      toolCalls: [{ arguments: { nested: { a: 'x', b: true }, a: 1, z: 2 }, name: 'fn', id: '1' }],
      content: '',
      role: 'assistant',
    };
    expect(messageDigest(a)).toBe(messageDigest(b));
  });

  it('detects prefix mutations in ContextCacheTracker and avoids redundant work on unchanged long prefixes', () => {
    let now = 1_000;
    const tracker = new ContextCacheTracker({ now: () => now });
    const prefix: ChatMessage[] = [
      { role: 'system', content: 'S'.repeat(16_384), cachePrefixLength: 8_192 },
      { role: 'user', content: 'Start' },
    ];
    for (let i = 0; i < 140; i++) {
      prefix.push(
        {
          role: 'assistant',
          content: '',
          thinkingBlocks: [{ thinking: `thought-${i}`, signature: `sig-${i}`, origin: { apiFormat: 'anthropic', model: 'm' } }],
          toolCalls: [{ id: `c-${i}`, name: 'read', arguments: { path: `/file-${i}.ts`, meta: { rev: i } } }],
        },
        { role: 'tool', toolCallId: `c-${i}`, name: 'read', content: `ok-${i}` },
      );
    }

    tracker.record({ scope: 'conv-1', prefixMessages: prefix, at: 1_000 }, 5_000);
    expect(tracker.predict({ scope: 'conv-1', prefixMessages: prefix, retentionMs: 60_000 })).toBe('likely-warm');

    // Mutate nested args deep inside the prefix -> must immediately miss cache!
    const targetToolCall = (prefix[40] as Extract<ChatMessage, { role: 'assistant' }>).toolCalls![0]!;
    (targetToolCall.arguments.meta as { rev: number }).rev = 999;
    expect(tracker.predict({ scope: 'conv-1', prefixMessages: prefix, retentionMs: 60_000 })).toBe('likely-cold');

    // Restore original value -> warm again
    (targetToolCall.arguments.meta as { rev: number }).rev = 19;
    expect(tracker.predict({ scope: 'conv-1', prefixMessages: prefix, retentionMs: 60_000 })).toBe('likely-warm');

    // Mutate scalar system cachePrefixLength -> cold
    (prefix[0] as Extract<ChatMessage, { role: 'system' }>).cachePrefixLength = 4_096;
    expect(tracker.predict({ scope: 'conv-1', prefixMessages: prefix, retentionMs: 60_000 })).toBe('likely-cold');
  });
});

describe('Provider SSE completion provenance', () => {
  it('OpenAI Chat: preserves stop, tool_calls, length, and maps content_filter, refusal, and truncated EOF away from stop', async () => {
    const runChat = async (frames: string[]) => {
      const fetchImpl: FetchLike = async () => sseResponse(frames);
      const provider = createOpenAiChatProvider(
        { id: 'chat', name: 'Chat', apiFormat: 'openai', baseUrl: 'https://api.example.invalid/v1', apiKey: 'k' },
        fetchImpl,
      );
      return collect(provider.stream({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }));
    };

    // Normal stop
    const normal = await runChat([
      'data: {"choices":[{"delta":{"content":"hello"},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    expect(normal.at(-1)).toEqual({ type: 'done', stopReason: 'stop' });

    // [DONE] without finish_reason still counts as explicit completion
    const doneOnly = await runChat([
      'data: {"choices":[{"delta":{"content":"hello"},"finish_reason":null}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    expect(doneOnly.at(-1)).toEqual({ type: 'done', stopReason: 'stop' });

    // content_filter must never map to stop
    const filtered = await runChat([
      'data: {"choices":[{"delta":{"content":"partial"},"finish_reason":"content_filter"}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    expect(filtered.at(-1)).toEqual({ type: 'done', stopReason: 'error' });

    // finish_reason: refusal must never map to stop
    const refusalReason = await runChat([
      'data: {"choices":[{"delta":{"content":"no"},"finish_reason":"refusal"}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    expect(refusalReason.at(-1)).toEqual({ type: 'done', stopReason: 'error' });

    // delta.refusal paired with finish_reason: stop must never map to stop
    const deltaRefusal = await runChat([
      'data: {"choices":[{"delta":{"refusal":"Cannot comply"},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    expect(deltaRefusal).toEqual([
      { type: 'text', delta: 'Cannot comply' },
      { type: 'done', stopReason: 'error' },
    ]);

    // Truncated EOF without [DONE] and without finish_reason -> error (and incomplete tool calls are not dispatched)
    const truncatedText = await runChat([
      'data: {"choices":[{"delta":{"content":"halfway"},"finish_reason":null}]}\n\n',
    ]);
    expect(truncatedText).toEqual([
      { type: 'text', delta: 'halfway' },
      { type: 'done', stopReason: 'error' },
    ]);

    const truncatedTool = await runChat([
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"write","arguments":"{\\"path\\":"}}]},"finish_reason":null}]}\n\n',
    ]);
    expect(truncatedTool).toEqual([{ type: 'done', stopReason: 'error' }]);
  });

  it('Anthropic: preserves end_turn/stop_sequence/tool_use/max_tokens, and maps pause_turn, refusal, and truncated EOF away from stop', async () => {
    const runAnt = async (frames: string[]) => {
      const fetchImpl: FetchLike = async () => sseResponse(frames);
      const provider = createAnthropicProvider(
        { id: 'anth', name: 'Anth', apiFormat: 'anthropic', baseUrl: 'https://api.example.invalid', apiKey: 'k' },
        fetchImpl,
      );
      return collect(provider.stream({ model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }] }));
    };

    for (const rawStop of ['end_turn', 'stop_sequence']) {
      const events = await runAnt([
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
        `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"${rawStop}"},"usage":{"output_tokens":2}}\n\n`,
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]);
      expect(events.at(-1)).toEqual({ type: 'done', stopReason: 'stop' });
    }

    const maxTok = await runAnt([
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"cut"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":10}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ]);
    expect(maxTok.at(-1)).toEqual({ type: 'done', stopReason: 'length' });

    for (const nonStop of ['pause_turn', 'refusal']) {
      const events = await runAnt([
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"paused"}}\n\n',
        `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"${nonStop}"},"usage":{"output_tokens":4}}\n\n`,
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]);
      expect(events.at(-1)).toEqual({ type: 'done', stopReason: 'error' });
    }

    // Truncated EOF during text (no message_delta, no message_stop)
    const truncatedText = await runAnt([
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\n',
    ]);
    expect(truncatedText).toEqual([
      { type: 'text', delta: 'partial' },
      { type: 'usage', usage: { input: 10, output: 1 } },
      { type: 'done', stopReason: 'error' },
    ]);

    // Truncated EOF during open tool_use throws retryable ProviderError
    await expect(
      runAnt([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"read","input":{}}}\n\n',
      ]),
    ).rejects.toBeInstanceOf(ProviderError);
  });

  it('OpenAI Responses: preserves completed/incomplete(max_output_tokens) and maps content_filter, refusal, and truncated EOF away from stop', async () => {
    const runResp = async (frames: string[]) => {
      const fetchImpl: FetchLike = async () => sseResponse(frames);
      const provider = createOpenAiResponsesProvider(
        { id: 'resp', name: 'Resp', apiFormat: 'openai-responses', baseUrl: 'https://api.example.invalid/v1', apiKey: 'k' },
        fetchImpl,
      );
      return collect(provider.stream({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }));
    };

    const normal = await runResp([
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"done"}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n',
    ]);
    expect(normal.at(-1)).toEqual({ type: 'done', stopReason: 'stop' });

    const maxOut = await runResp([
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"cut"}\n\n',
      'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}\n\n',
    ]);
    expect(maxOut.at(-1)).toEqual({ type: 'done', stopReason: 'length' });

    const contentFiltered = await runResp([
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"blocked"}\n\n',
      'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"content_filter"}}}\n\n',
    ]);
    expect(contentFiltered.at(-1)).toEqual({ type: 'done', stopReason: 'error' });

    const completedWithFilter = await runResp([
      'event: response.completed\ndata: {"type":"response.completed","response":{"status":"incomplete","incomplete_details":{"reason":"content_filter"}}}\n\n',
    ]);
    expect(completedWithFilter.at(-1)).toEqual({ type: 'done', stopReason: 'error' });

    const refusalEvents = await runResp([
      'event: response.refusal.delta\ndata: {"type":"response.refusal.delta","delta":"I cannot help with that."}\n\n',
      'event: response.refusal.done\ndata: {"type":"response.refusal.done","refusal":"I cannot help with that."}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n',
    ]);
    expect(refusalEvents).toEqual([
      { type: 'text', delta: 'I cannot help with that.' },
      { type: 'done', stopReason: 'error' },
    ]);

    // Truncated EOF without response.completed / response.incomplete / [DONE]
    const truncatedText = await runResp([
      'event: response.created\ndata: {"type":"response.created","response":{"model":"gpt-5"}}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial"}\n\n',
    ]);
    expect(truncatedText).toEqual([
      { type: 'text', delta: 'partial' },
      { type: 'done', stopReason: 'error' },
    ]);

    // Truncated EOF with an unfinished function_call must not execute partial args
    const truncatedCall = await runResp([
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"fc_1","type":"function_call","call_id":"c1","name":"write","arguments":""}}\n\n',
      'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_1","output_index":0,"delta":"{\\"path\\":"}\n\n',
    ]);
    expect(truncatedCall).toEqual([{ type: 'done', stopReason: 'error' }]);
  });
});

describe('SSE streaming first-chunk dispatch and glued/split framing', () => {
  it('yields the first SSE event immediately without waiting for subsequent chunks or EOF', async () => {
    const enc = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    let activityCalls = 0;
    const it = parseSse(body, { onActivity: () => { activityCalls += 1; } })[Symbol.asyncIterator]();

    // Comment keepalive must NOT trigger onActivity when buffered partially
    controller.enqueue(enc.encode(': keepalive'));
    await Promise.resolve();
    expect(activityCalls).toBe(0);

    // Finish comment + first real SSE event -> yields immediately while stream remains open
    controller.enqueue(enc.encode('\n\ndata: {"delta":"first"}\n\n'));
    const first = await it.next();
    expect(first.done).toBe(false);
    expect(first.value).toEqual({ data: '{"delta":"first"}' });
    expect(activityCalls).toBeGreaterThan(0);

    // Glued JSON frames on a single data: line also yield cleanly
    controller.enqueue(enc.encode('data: {"a":1}data: {"a":2}data: [DONE]\n\n'));
    expect((await it.next()).value).toEqual({ data: '{"a":1}' });
    expect((await it.next()).value).toEqual({ data: '{"a":2}' });
    expect((await it.next()).value).toEqual({ data: '[DONE]' });

    controller.close();
    expect((await it.next()).done).toBe(true);
  });
});
