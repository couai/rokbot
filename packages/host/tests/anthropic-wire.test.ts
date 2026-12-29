import { expect, it } from 'vitest';
import { systemPromptMessage } from '../src/kernel/prompt/sections.js';
import { createAnthropicProvider } from '../src/kernel/providers/anthropic.js';
import { createOpenAiChatProvider } from '../src/kernel/providers/openai-chat.js';
import type { ChatMessage, FetchLike, StreamEvent, StreamRequest } from '../src/kernel/providers/types.js';

const model = 'auto/deepseek-v4.1-flash';
const route = { id: 'bench', name: 'Bench', baseUrl: 'https://provider.invalid/v1' };
const tools = [{ name: 'read', description: 'Read', parameters: { type: 'object' } }];
const user: ChatMessage = { role: 'user', content: 'Inspect' };
const call = (id: string) => ({ name: 'read', id, arguments: { path: id } });
const result = (id: string): Extract<ChatMessage, { role: 'tool' }> => ({ role: 'tool', name: 'read', toolCallId: id, content: id });
const stream = (...frames: object[]) => new Response(
  frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join(''),
  { headers: { 'content-type': 'text/event-stream' } },
);

type Block = Record<string, unknown>;
type Body = {
  system: Block[]; tools: Block[]; messages: { role: string; content: Block[] }[];
  thinking?: unknown; output_config?: unknown;
};

function capture(respond = (_attempt: number) => stream({ type: 'message_stop' })) {
  const bodies: Body[] = [];
  const fetch: FetchLike = async (_, init) => {
    bodies.push(JSON.parse(String(init.body)));
    return respond(bodies.length);
  };
  const provider = createAnthropicProvider({ ...route, apiFormat: 'anthropic' }, fetch);
  const send = async (req: Partial<StreamRequest> = {}) => {
    const events: StreamEvent[] = [];
    for await (const event of provider.stream({ model, messages: [user], promptCache: true, ...req })) events.push(event);
    return events;
  };
  return { bodies, fetch, send, provider };
}

it('keeps the pinned catalog in the system breakpoint and the private suffix and summary outside it', async () => {
  const { bodies, send } = capture();
  const profile = '## Bot profile\n- Name: 猫';
  const shared = 'Rules 🐱\n\nRead';
  const pinned = shared + '\n\n' + profile;
  const system = systemPromptMessage({
    role: 'parent', promptId: 'parent', prompt: pinned.replace('Read', 'Read Edit'), staticDigest: 'same',
    sections: [{ tier: 'bot', key: 'profile', content: profile }], runtimeContext: { digest: 'new', sections: [] },
  }, pinned);
  const messages: ChatMessage[] = [system, { role: 'system', content: 'summary' }, user];
  await send({ messages, cacheTtl: '1h' });
  expect(bodies[0]!.system).toEqual([
    { type: 'text', text: shared, cache_control: { type: 'ephemeral', ttl: '1h' } },
    { type: 'text', text: '\n\n' + profile + '\n\nsummary' },
  ]);
  await send({ messages, promptCache: false });
  expect(bodies[1]!.system).toBe(pinned + '\n\nsummary');
  expect(JSON.stringify(bodies)).not.toContain('cachePrefixLength');
});

it('keeps DeepSeek request prefixes identical over 14 tool batches, including an untagged Host nudge', async () => {
  const { bodies, send } = capture();
  const messages: ChatMessage[] = [{ role: 'system', content: 'Rules' }, user];
  await send({ messages, tools });
  for (let i = 0; i < 14; i++) {
    const id = String(i);
    messages.push({ role: 'assistant', content: '', toolCalls: [call(id)] }, result(id));
    if (i === 1) messages.push({ role: 'user', turnContinuation: true, content: 'Continue.' });
    await send({ messages, tools });
    const prev = bodies[i]!, next = bodies[i + 1]!;
    expect(next.system).toEqual(prev.system);
    expect(next.tools).toEqual(prev.tools);
    expect(JSON.stringify(next.messages.slice(0, prev.messages.length))).toBe(JSON.stringify(prev.messages));
  }
  expect(JSON.stringify(bodies)).not.toContain('turnContinuation');
});

it('puts parallel results before guidance and images, and caches only stable Claude blocks within four slots', async () => {
  const { bodies, send } = capture();
  const messages: ChatMessage[] = [
    { role: 'system', content: 'Rules' }, user, { role: 'assistant', content: '', toolCalls: [call('a'), call('b')] },
    result('a'), { role: 'user', turnContinuation: true, content: 'Continue.', images: [{ mimeType: 'image/png', base64: 'QQ==' }] },
    { ...result('b'), isError: true }, { role: 'user', content: '<system-reminder>Update</system-reminder>' },
  ];
  await send({ messages, model: 'claude-sonnet-4-6', tools, cacheTtl: '5m' });
  const body = bodies[0]!;
  const blocks = body.messages[2]!.content;
  expect(blocks.map(b => b.type)).toEqual(['tool_result', 'tool_result', 'image', 'text', 'text']);
  expect(blocks[0]).toEqual({ type: 'tool_result', tool_use_id: 'a', content: 'a' });
  expect(blocks[1]).toEqual({ type: 'tool_result', tool_use_id: 'b', content: 'b', is_error: true,
    cache_control: { type: 'ephemeral' } });
  expect(JSON.stringify(body).match(/"cache_control"/g)).toHaveLength(4);
  await send({ model: 'claude-sonnet-4-6', messages: [messages.at(-1)!] });
  expect(JSON.stringify(bodies[1])).not.toContain('cache_control');
});

it('sends equivalent canonical tool schemas and preserves literal __proto__ in schemas and tool inputs', async () => {
  const { bodies, fetch, send } = capture();
  const properties = JSON.parse('{"z":{"type":"number"},"__proto__":{"type":"string"},"a":{"type":"boolean"}}');
  const schema = { type: 'object', properties };
  const args = JSON.parse('{"z":1,"__proto__":"value","a":true}');
  const req: StreamRequest = {
    model, promptCache: true, tools: [{ ...tools[0]!, parameters: schema }],
    messages: [user, { role: 'assistant', content: '', toolCalls: [{ ...call('a'), arguments: args }] }, result('a')],
  };
  await send(req);
  const chat = createOpenAiChatProvider({ ...route, apiFormat: 'openai' }, fetch);
  for await (const _ of chat.stream(req)) { /* inspect both payloads */ }
  expect(bodies[0]!.tools[0]!.input_schema).toEqual(schema);
  expect(bodies[1]!.tools[0]!.function).toEqual({ name: 'read', description: 'Read', parameters: schema });
  expect(JSON.stringify(bodies[0]!.messages[1]!.content[0]!.input)).toBe('{"__proto__":"value","a":true,"z":1}');
  expect(Object.keys(properties)).toEqual(['z', '__proto__', 'a']);
});

it('honors explicit DeepSeek effort, and scopes unsigned thinking to the same live tool loop and route', async () => {
  const { bodies, send } = capture();
  const assistant: ChatMessage = {
    role: 'assistant', content: '', toolCalls: [call('a')], reasoning: 'private',
    reasoningOrigin: { apiFormat: 'anthropic', providerId: 'bench', model },
  };
  const messages: ChatMessage[] = [user, assistant, result('a'), { role: 'user', turnContinuation: true, content: 'Continue' }];
  await send({ messages });
  expect(bodies[0]!.thinking).toBeUndefined();
  expect(bodies[0]!.messages[1]!.content[0]).toEqual({ type: 'thinking', thinking: 'private' });
  await send({ messages, effort: 'low' });
  expect(bodies[1]).toMatchObject({ thinking: { type: 'enabled' }, output_config: { effort: 'low' } });
  await send({ messages, effort: 'none' });
  expect(bodies[2]!.thinking).toEqual({ type: 'disabled' });
  expect(bodies[2]!.output_config).toBeUndefined();
  await send({ messages: [...messages, user] });
  await send({ messages, model: 'deepseek-v4-pro' });
  await send({ messages, model: 'claude-sonnet-4-6' });
  for (const origin of [{ providerId: 'other' }, { apiFormat: 'openai' as const }]) {
    await send({ messages: [user, { ...assistant, reasoningOrigin: { ...assistant.reasoningOrigin!, ...origin } }, result('a')] });
  }
  expect(JSON.stringify(bodies.slice(2))).not.toContain('private');
});

it('retries a rejected replay once while preserving tool arguments, results and explicit effort', async () => {
  const { bodies, send } = capture(n => n === 1
    ? new Response(JSON.stringify({ error: { message: 'Invalid signature in thinking block' } }), { status: 400 })
    : stream({ type: 'message_stop' }));
  const messages: ChatMessage[] = [user, {
    role: 'assistant', content: '', toolCalls: [call('a')], reasoning: 'private',
    reasoningOrigin: { apiFormat: 'anthropic', providerId: 'bench', model },
  }, result('a')];
  await send({ messages, effort: 'high' });
  expect(bodies).toHaveLength(2);
  expect(bodies[1]!.thinking).toEqual({ type: 'enabled' });
  expect(bodies[1]!.messages[1]!.content).toEqual(bodies[0]!.messages[1]!.content.slice(1));
  expect(bodies[1]!.messages[2]).toEqual(bodies[0]!.messages[2]);
  await send({ messages, effort: 'none' });
  expect(bodies[2]!.thinking).toEqual({ type: 'disabled' });
});

it('keeps start-only inputs at block stop and stream finish, preferring streamed JSON, with one cumulative usage', async () => {
  const start = (index: number) => ({ type: 'content_block_start', index,
    content_block: { type: 'tool_use', id: String(index), name: 'read', input: { path: String(index) } } });
  const { send } = capture(() => stream(
    { type: 'message_start', message: { usage: { input_tokens: 200, cache_read_input_tokens: 800 } } },
    start(1), { type: 'content_block_stop', index: 1 },
    start(2), { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"path":"new"}' } },
    { type: 'content_block_stop', index: 2 }, start(3),
    { type: 'message_delta', usage: { output_tokens: 3 } },
    { type: 'message_delta', usage: { output_tokens: 8 } },
    { type: 'message_stop', usage: { cache_creation_input_tokens: 20 } },
  ));
  expect(await send()).toEqual([
    { type: 'tool-call', call: call('1') }, { type: 'tool-call', call: { ...call('2'), arguments: { path: 'new' } } },
    { type: 'tool-call', call: call('3') },
    { type: 'usage', usage: { input: 1020, cacheRead: 800, cacheWrite: 20, output: 8 } },
    { type: 'done', stopReason: 'tool_calls' },
  ]);
});

it('preserves reported reasoning as an output detail without treating missing counts as zero', async () => {
  for (const [detail, expected] of [
    [{}, {}],
    [{ reasoning_tokens: 0 }, { reasoning: 0 }],
    [{ output_tokens_details: { reasoning_tokens: 4 } }, { reasoning: 4 }],
    [{ completion_tokens_details: { reasoning_tokens: 3 } }, { reasoning: 3 }],
    [{ reasoning_tokens: -1, reasoning_output_tokens: 2 }, { reasoning: 2 }],
  ]) {
    const { send } = capture(() => stream(
      { type: 'message_delta', usage: { output_tokens: 5, ...detail } },
      { type: 'message_delta', usage: { output_tokens: 8 } },
      { type: 'message_stop' },
    ));
    expect((await send())[0]).toEqual({ type: 'usage', usage: { input: 0, output: 8, ...expected } });
  }
});

it('never executes start-only input on a bare disconnect', async () => {
  const { provider } = capture(() => stream(
    { type: 'message_start', message: { usage: { input_tokens: 12, output_tokens: 1 } } },
    { type: 'content_block_start', content_block: { type: 'tool_use', id: 'cut', name: 'write', input: { path: 'x' } } },
  ));
  const events: StreamEvent[] = [];
  const collect = async () => {
    for await (const event of provider.stream({ model, messages: [user] })) events.push(event);
  };
  await expect(collect()).rejects.toMatchObject({ name: 'ProviderError', retryable: true });
  expect(events).toEqual([{ type: 'usage', usage: { input: 12, output: 1 } }]);
});

it('keeps completed calls but never dispatches a cut-off tool input at the output limit', async () => {
  const done = { type: 'tool-call', call: call('a') };
  const end = { type: 'done', stopReason: 'length' };
  const partial = '{"path":"x","content":"unfinished';
  const cut = { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: partial } };
  for (const tail of [[], [cut], [cut, { type: 'content_block_stop', index: 1 }]]) {
    const { send } = capture(() => stream(
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'a', name: 'read', input: { path: 'a' } } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'cut', name: 'write', input: {} } },
      ...tail,
      { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 42 } },
      { type: 'message_stop' },
    ));
    expect(await send({ maxOutputTokens: 42 })).toEqual([done, { type: 'usage', usage: { input: 0, output: 42 } }, end]);
  }
  const chat = createOpenAiChatProvider({ ...route, apiFormat: 'openai' }, async () => stream(
    { choices: [{ delta: { tool_calls: [
      { index: 0, id: 'a', function: { name: 'read', arguments: '{"path":"a"}' } },
      { index: 1, id: 'cut', function: { name: 'write', arguments: partial } },
    ] }, finish_reason: 'length' }] },
  ));
  const events: StreamEvent[] = [];
  for await (const event of chat.stream({ model, messages: [user] })) events.push(event);
  expect(events).toEqual([done, end]);
});

it('surfaces unnamed gateway errors instead of completing an empty reply', async () => {
  const { send } = capture(() => stream({ error: { message: 'Generation timed out' } }));
  await expect(send()).rejects.toMatchObject({ name: 'ProviderError', retryable: true, message: 'Generation timed out' });
});

it('keeps signed thinking on its requested route even when the relay resolves an alias', async () => {
  const alias = 'claude-sonnet-4-6';
  const { bodies, send } = capture(() => stream(
    { type: 'message_start', message: { model: alias + '-20260101' } },
    { type: 'content_block_start', content_block: { type: 'thinking', thinking: 'private', signature: 'sig' } },
    { type: 'content_block_stop' }, { type: 'message_stop' },
  ));
  const signature = (await send({ model: alias })).find(e => e.type === 'reasoning-signature')!;
  const messages: ChatMessage[] = [user, {
    role: 'assistant', content: 'Ok', toolCalls: [call('a')],
    thinkingBlocks: [{ thinking: signature.thinking!, signature: signature.signature, origin: signature.origin }],
  }, result('a')];
  await send({ model: alias, messages });
  await send({ messages });
  expect(bodies[1]!.messages[1]!.content[0]).toEqual({ type: 'thinking', thinking: 'private', signature: 'sig' });
  expect(bodies[2]!.messages[1]!.content.map(b => b.type)).toEqual(['text', 'tool_use']);
});

it('retains cumulative usage on late failure without flushing an unfinished tool call', async () => {
  const { provider } = capture(() => stream(
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Checking' } },
    { type: 'content_block_start', content_block: { type: 'tool_use', name: 'read', id: 'unfinished' } },
    { type: 'message_delta', usage: { input_tokens: 8, output_tokens: 3 } },
    { type: 'error', error: { type: 'invalid_request_error', message: 'Interrupted' } },
  ));
  const events: StreamEvent[] = [];
  const collect = async () => {
    for await (const event of provider.stream({ model, messages: [user] })) events.push(event);
  };
  await expect(collect()).rejects.toMatchObject({ message: 'Interrupted', retryable: false });
  expect(events).toEqual([
    { type: 'text', delta: 'Checking' },
    { type: 'usage', usage: { input: 8, output: 3 } },
  ]);
});
