import { afterEach, describe, expect, it, vi } from 'vitest';
import { planContext, stablePrefixMessageDigest } from '../src/kernel/context-planner.js';
import * as contextCacheTracker from '../src/kernel/engine/context-cache-tracker.js';
import * as canonicalJson from '../src/kernel/providers/canonical-json.js';
import { createAnthropicProvider } from '../src/kernel/providers/anthropic.js';
import type { ChatMessage, StreamEvent, ToolSpec } from '../src/kernel/providers/types.js';

afterEach(() => {
  vi.restoreAllMocks();
});

async function drainEvents(iter: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

function makeAnthropicSseResponse(): Response {
  const body =
    'data: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}\n\n' +
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n' +
    'data: {"type":"content_block_stop","index":0}\n\n' +
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n' +
    'data: {"type":"message_stop"}\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('context-planner WeakMap memoization', () => {
  it('hits WeakMap cache for unchanged assistant (with toolCalls) and tool messages without re-hashing', async () => {
    const digestSpy = vi.spyOn(contextCacheTracker, 'messageDigest');

    const assistantMsg: Extract<ChatMessage, { role: 'assistant' }> = {
      role: 'assistant',
      content: 'Running tool',
      reasoning: 'private thought',
      thinkingBlocks: [{ thinking: 'private thought', signature: 'sig-1' }],
      toolCalls: [
        {
          id: 'tc-1',
          name: 'box_exec',
          arguments: { cmd: 'ls -la', nested: { flags: ['-a', '-l'], retry: 0 } },
        },
      ],
    };
    const toolMsg: Extract<ChatMessage, { role: 'tool' }> = {
      role: 'tool',
      toolCallId: 'tc-1',
      name: 'box_exec',
      content: 'file1\nfile2\n',
    };

    const expectedAssistantDigest = contextCacheTracker.messageDigest({
      role: assistantMsg.role,
      content: assistantMsg.content,
      toolCalls: assistantMsg.toolCalls,
    });
    const expectedToolDigest = contextCacheTracker.messageDigest({
      role: toolMsg.role,
      toolCallId: toolMsg.toolCallId,
      name: toolMsg.name,
      content: toolMsg.content,
    });
    digestSpy.mockClear();

    // First call computes and populates WeakMap
    expect(stablePrefixMessageDigest(assistantMsg)).toBe(expectedAssistantDigest);
    expect(stablePrefixMessageDigest(toolMsg)).toBe(expectedToolDigest);
    expect(digestSpy).toHaveBeenCalledTimes(2);

    digestSpy.mockClear();

    // Repeated calls (and planContext prefix checks) hit WeakMap without calling messageDigest again
    for (let i = 0; i < 5; i++) {
      expect(stablePrefixMessageDigest(assistantMsg)).toBe(expectedAssistantDigest);
      expect(stablePrefixMessageDigest(toolMsg)).toBe(expectedToolDigest);
    }
    expect(digestSpy).not.toHaveBeenCalled();

    // planContext across steps reusing the same message objects also hits WeakMap
    const system: ChatMessage = { role: 'system', content: 'System' };
    const user: ChatMessage = { role: 'user', content: 'Go' };
    const raw: ChatMessage[] = [system, user, assistantMsg, toolMsg];
    const step1 = await planContext(raw, { maxContextTokens: 128_000 });
    digestSpy.mockClear();
    raw.push({ role: 'assistant', content: 'Done' }, { role: 'user', content: 'Next' });
    const step2 = await planContext(raw, { maxContextTokens: 128_000, previous: step1.nextSentState });
    expect(step2.rebuildReason).toBe('none');
    // Only the newly appended messages may call messageDigest; assistantMsg and toolMsg do not.
    const hashedArgs = digestSpy.mock.calls.map(([arg]) => arg);
    expect(hashedArgs).not.toContainEqual(
      expect.objectContaining({ role: 'assistant', toolCalls: assistantMsg.toolCalls }),
    );
    expect(hashedArgs).not.toContainEqual(
      expect.objectContaining({ role: 'tool', toolCallId: 'tc-1' }),
    );
  });

  it('zero-rechecks deeply frozen assistant and tool messages', () => {
    const digestSpy = vi.spyOn(contextCacheTracker, 'messageDigest');
    const frozenAssistant: ChatMessage = Object.freeze({
      role: 'assistant',
      content: 'Frozen',
      toolCalls: Object.freeze([
        Object.freeze({
          id: 'tc-f',
          name: 'read',
          arguments: Object.freeze({ path: '/tmp/a', opts: Object.freeze(['utf8']) }),
        }),
      ]) as unknown as NonNullable<Extract<ChatMessage, { role: 'assistant' }>['toolCalls']>,
    });
    const frozenTool: ChatMessage = Object.freeze({
      role: 'tool',
      toolCallId: 'tc-f',
      name: 'read',
      content: 'ok',
      isError: false,
    });

    const d1 = stablePrefixMessageDigest(frozenAssistant);
    const d2 = stablePrefixMessageDigest(frozenTool);
    expect(digestSpy).toHaveBeenCalledTimes(2);
    digestSpy.mockClear();

    expect(stablePrefixMessageDigest(frozenAssistant)).toBe(d1);
    expect(stablePrefixMessageDigest(frozenTool)).toBe(d2);
    expect(digestSpy).not.toHaveBeenCalled();
  });

  it('invalidates WeakMap cache accurately on in-place mutations to content, toolCallId, isError, or toolCalls[].arguments', () => {
    const assistantMsg: Extract<ChatMessage, { role: 'assistant' }> = {
      role: 'assistant',
      content: 'initial',
      toolCalls: [
        {
          id: 'tc-1',
          name: 'write',
          arguments: { path: 'a.txt', nested: { lines: ['one'] } },
        },
      ],
    };

    const d0 = stablePrefixMessageDigest(assistantMsg);
    expect(stablePrefixMessageDigest(assistantMsg)).toBe(d0);

    // Mutate nested array inside toolCalls[0].arguments
    (assistantMsg.toolCalls![0]!.arguments.nested as { lines: string[] }).lines.push('two');
    const d1 = stablePrefixMessageDigest(assistantMsg);
    expect(d1).not.toBe(d0);
    expect(d1).toBe(
      contextCacheTracker.messageDigest({
        role: assistantMsg.role,
        content: assistantMsg.content,
        toolCalls: assistantMsg.toolCalls,
      }),
    );

    // Mutate assistant content
    assistantMsg.content = 'updated';
    const d2 = stablePrefixMessageDigest(assistantMsg);
    expect(d2).not.toBe(d1);
    expect(d2).toBe(
      contextCacheTracker.messageDigest({
        role: assistantMsg.role,
        content: assistantMsg.content,
        toolCalls: assistantMsg.toolCalls,
      }),
    );

    // Mutate toolCalls array (push another call)
    assistantMsg.toolCalls!.push({ id: 'tc-2', name: 'read', arguments: { path: 'b.txt' } });
    const d3 = stablePrefixMessageDigest(assistantMsg);
    expect(d3).not.toBe(d2);
    expect(d3).toBe(
      contextCacheTracker.messageDigest({
        role: assistantMsg.role,
        content: assistantMsg.content,
        toolCalls: assistantMsg.toolCalls,
      }),
    );

    // Tool message mutations: content, toolCallId, isError
    const toolMsg: Extract<ChatMessage, { role: 'tool' }> = {
      role: 'tool',
      toolCallId: 'tc-1',
      name: 'write',
      content: 'ok',
    };
    const t0 = stablePrefixMessageDigest(toolMsg);
    expect(stablePrefixMessageDigest(toolMsg)).toBe(t0);

    toolMsg.content = 'changed';
    const t1 = stablePrefixMessageDigest(toolMsg);
    expect(t1).not.toBe(t0);

    toolMsg.toolCallId = 'tc-99';
    const t2 = stablePrefixMessageDigest(toolMsg);
    expect(t2).not.toBe(t1);

    toolMsg.isError = true;
    const t3 = stablePrefixMessageDigest(toolMsg);
    expect(t3).not.toBe(t2);
    expect(t3).toBe(
      contextCacheTracker.messageDigest({
        role: toolMsg.role,
        toolCallId: toolMsg.toolCallId,
        name: toolMsg.name,
        content: toolMsg.content,
        isError: true,
      }),
    );

    toolMsg.isError = false;
    const t4 = stablePrefixMessageDigest(toolMsg);
    expect(t4).toBe(
      contextCacheTracker.messageDigest({
        role: toolMsg.role,
        toolCallId: toolMsg.toolCallId,
        name: toolMsg.name,
        content: toolMsg.content,
      }),
    );
  });
});

describe('anthropic provider WeakMap memoization', () => {
  it('reuses converted tool schemas across steps and preserves cache_control without mutating frozen inputs', async () => {
    const sortSpy = vi.spyOn(canonicalJson, 'sortToolsDeterministically');
    const payloads: Record<string, unknown>[] = [];
    const provider = createAnthropicProvider(
      {
        id: 'anthropic-test',
        name: 'Anthropic Test',
        apiFormat: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        apiKey: 'sk-ant-test',
      },
      async (_url, init) => {
        payloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return makeAnthropicSseResponse();
      },
    );

    const frozenTools = canonicalJson.snapshotToolCatalog([
      {
        name: 'zebra',
        description: 'Zebra tool',
        parameters: { type: 'object', properties: { b: { type: 'string' }, a: { type: 'number' } } },
      },
      {
        name: 'alpha',
        description: 'Alpha tool',
        parameters: { type: 'object', properties: { z: { type: 'boolean' }, m: { type: 'string' } } },
      },
    ]);

    const messages: ChatMessage[] = [{ role: 'user', content: 'hi' }];

    // Step 1 with 5m promptCache
    await drainEvents(provider.stream({ model: 'claude-sonnet-4-6', messages, tools: frozenTools, promptCache: true }));
    expect(sortSpy).toHaveBeenCalledTimes(1);

    // Step 2 with same frozenTools & 5m promptCache -> hits anthropicToolBundleCache
    await drainEvents(provider.stream({ model: 'claude-sonnet-4-6', messages, tools: frozenTools, promptCache: true }));
    expect(sortSpy).toHaveBeenCalledTimes(1);
    expect(payloads[1]!.tools).toEqual(payloads[0]!.tools);
    const tools0 = payloads[0]!.tools as Array<Record<string, unknown>>;
    expect(tools0.map((t) => t.name)).toEqual(['alpha', 'zebra']);
    expect(tools0[0]!.cache_control).toBeUndefined();
    expect(tools0[1]!.cache_control).toEqual({ type: 'ephemeral' });

    // Step 3 switching to 1h cacheTtl and back to uncached must reuse sortedBaseTools without mutating frozen inputs
    await drainEvents(
      provider.stream({ model: 'claude-sonnet-4-6', messages, tools: frozenTools, promptCache: true, cacheTtl: '1h' }),
    );
    expect(sortSpy).toHaveBeenCalledTimes(1);
    const tools2 = payloads[2]!.tools as Array<Record<string, unknown>>;
    expect(tools2[1]!.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });

    await drainEvents(provider.stream({ model: 'claude-sonnet-4-6', messages, tools: frozenTools, promptCache: false }));
    const tools3 = payloads[3]!.tools as Array<Record<string, unknown>>;
    expect(tools3.map((t) => t.name)).toEqual(['zebra', 'alpha']);
    expect(tools3[0]!.cache_control).toBeUndefined();
    expect(tools3[1]!.cache_control).toBeUndefined();

    // Re-running 5m still produces 5m (not polluted by 1h)
    await drainEvents(provider.stream({ model: 'claude-sonnet-4-6', messages, tools: frozenTools, promptCache: true }));
    const tools4 = payloads[4]!.tools as Array<Record<string, unknown>>;
    expect(tools4[1]!.cache_control).toEqual({ type: 'ephemeral' });
    expect(sortSpy).toHaveBeenCalledTimes(1);

    // Mutable tools: hits when unchanged, invalidates on nested schema mutation or array push
    const mutableTools: ToolSpec[] = [
      {
        name: 'beta',
        description: 'Beta v1',
        parameters: { type: 'object', properties: { x: { type: 'string' } } },
      },
    ];
    await drainEvents(provider.stream({ model: 'claude-sonnet-4-6', messages, tools: mutableTools, promptCache: true }));
    expect(sortSpy).toHaveBeenCalledTimes(2);
    await drainEvents(provider.stream({ model: 'claude-sonnet-4-6', messages, tools: mutableTools, promptCache: true }));
    expect(sortSpy).toHaveBeenCalledTimes(2);

    (mutableTools[0]!.parameters.properties as Record<string, { type: string }>).x!.type = 'number';
    await drainEvents(provider.stream({ model: 'claude-sonnet-4-6', messages, tools: mutableTools, promptCache: true }));
    expect(sortSpy).toHaveBeenCalledTimes(3);
    const toolsAfterEdit = payloads[7]!.tools as Array<{ input_schema: { properties: { x: { type: string } } } }>;
    expect(toolsAfterEdit[0]!.input_schema.properties.x.type).toBe('number');

    mutableTools.push({
      name: 'gamma',
      description: 'Gamma',
      parameters: { type: 'object', properties: {} },
    });
    await drainEvents(provider.stream({ model: 'claude-sonnet-4-6', messages, tools: mutableTools, promptCache: true }));
    expect(sortSpy).toHaveBeenCalledTimes(4);
    expect((payloads[8]!.tools as unknown[]).length).toBe(2);
  });

  it('memoizes canonicalizeJson(tc.arguments) across steps and invalidates on nested or top-level mutations', async () => {
    const canonSpy = vi.spyOn(canonicalJson, 'canonicalizeJson');
    const payloads: Record<string, unknown>[] = [];
    const provider = createAnthropicProvider(
      {
        id: 'anthropic-test',
        name: 'Anthropic Test',
        apiFormat: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        apiKey: 'sk-ant-test',
      },
      async (_url, init) => {
        payloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return makeAnthropicSseResponse();
      },
    );

    const args: Record<string, unknown> = JSON.parse('{"z":1,"__proto__":"v1","nested":{"b":true,"a":["x"]}}');
    const messages: ChatMessage[] = [
      { role: 'user', content: 'run' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc-1', name: 'my_tool', arguments: args }],
      },
      { role: 'tool', toolCallId: 'tc-1', name: 'my_tool', content: 'done' },
    ];

    await drainEvents(provider.stream({ model: 'claude-sonnet-4-6', messages, promptCache: true }));
    expect(canonSpy).toHaveBeenCalledTimes(1);

    // Step 2: appending new turn reuses historical tc-1 arguments without re-canonicalizing
    messages.push({ role: 'user', content: 'next' });
    await drainEvents(provider.stream({ model: 'claude-sonnet-4-6', messages, promptCache: true }));
    expect(canonSpy).toHaveBeenCalledTimes(1);

    const getToolInput = (idx: number) =>
      ((payloads[idx]!.messages as Array<{ content: Array<{ type: string; input?: unknown }> }>)[1]!.content[0]!)
        .input;
    expect(JSON.stringify(getToolInput(0))).toBe('{"__proto__":"v1","nested":{"a":["x"],"b":true},"z":1}');
    expect(JSON.stringify(getToolInput(1))).toBe(JSON.stringify(getToolInput(0)));

    // Mutate nested array and top-level key in-place -> cache invalidates and recomputes
    (args.nested as { a: string[] }).a.push('y');
    args.a = 0;

    await drainEvents(provider.stream({ model: 'claude-sonnet-4-6', messages, promptCache: true }));
    expect(canonSpy).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(getToolInput(2))).toBe('{"__proto__":"v1","a":0,"nested":{"a":["x","y"],"b":true},"z":1}');
  });
});
