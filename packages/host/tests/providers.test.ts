import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ProviderError,
  createAnthropicProvider,
  createOpenAiChatProvider,
  createOpenAiResponsesProvider,
  createProvider,
  parseSse,
  type StreamEvent,
  type StreamRequest,
} from '../src/kernel/providers/index.js';

interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.close(() => resolve());
        }),
    ),
  );
});

async function startServer(
  handler: (req: RecordedRequest, res: http.ServerResponse, rawReq: http.IncomingMessage) => void | Promise<void>,
): Promise<{ baseUrl: string; requests: RecordedRequest[] }> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    }
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const parsed: RecordedRequest = {
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      headers: req.headers,
      body: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {},
    };
    requests.push(parsed);
    await handler(parsed, res, req);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${addr.port}/v1`, requests };
}

function streamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(enc.encode(c));
      }
      controller.close();
    },
  });
}

async function collectEvents(iter: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const ev of iter) {
    events.push(ev);
  }
  return events;
}

describe('parseSse', () => {
  it('handles CRLF, chunk-split CRLF, comments, multi-line data, and event names', async () => {
    const stream = streamFromChunks([
      ': keepalive\r\n',
      'event: message_start\r',
      '\ndata: line1\n',
      'data:line2\r\n\r\n',
      'event: delta\ndata: {"a":',
      '1}\n\n',
      'data: trailing-without-blank-line',
    ]);

    const events = [];
    for await (const ev of parseSse(stream)) {
      events.push(ev);
    }

    expect(events).toEqual([
      { event: 'message_start', data: 'line1\nline2' },
      { event: 'delta', data: '{"a":1}' },
      { data: 'trailing-without-blank-line' },
    ]);
  });
});

describe('OpenAI Chat Completions provider', () => {
  it('sends expected request payload and parses reasoning, text, split tool calls, and usage', async () => {
    const { baseUrl, requests } = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const sse = [
        'data: {"choices":[{"index":0,"delta":{"reasoning_content":"Think..."}}]}\n\n',
        'data: {"choices":[{"index":0,"delta":{"content":"Hello "}}]}\n\n',
        'data: {"choices":[{"index":0,"delta":{"content":"world"}}]}\n\n',
        'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":"}}]}}]}\n\n',
        'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"/tmp/a\\"}"}}]}}]}\n\n',
        'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"call_bad","type":"function","function":{"name":"broken","arguments":"{not-json"}}]}}]}\n\n',
        'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":45,"prompt_tokens_details":{"cached_tokens":30},"completion_tokens_details":{"reasoning_tokens":15}}}\n\n',
        'data: [DONE]\n\n',
      ];
      for (const chunk of sse) res.write(chunk);
      res.end();
    });

    const provider = createOpenAiChatProvider({
      id: 'openai-main',
      name: 'OpenAI',
      apiFormat: 'openai',
      baseUrl: `${baseUrl}/`, // trailing slash tolerated
      apiKey: 'sk-test-123',
      headers: { 'x-custom': 'yes' },
    });

    const req: StreamRequest = {
      model: 'gpt-5',
      effort: 'high',
      maxOutputTokens: 1024,
      temperature: 0.2,
      tools: [
        {
          name: 'read_file',
          description: 'Read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        },
      ],
      messages: [
        { role: 'system', content: 'Be helpful.' },
        {
          role: 'user',
          content: 'Inspect this',
          images: [{ mimeType: 'image/png', base64: 'AAAA' }],
        },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'call_prev', name: 'ping', arguments: { ok: true } }],
        },
        { role: 'tool', toolCallId: 'call_prev', name: 'ping', content: 'pong' },
      ],
    };

    const events = await collectEvents(provider.stream(req));

    expect(requests).toHaveLength(1);
    const sent = requests[0]!;
    expect(sent.method).toBe('POST');
    expect(sent.url).toBe('/v1/chat/completions');
    expect(sent.headers.authorization).toBe('Bearer sk-test-123');
    expect(sent.headers['x-custom']).toBe('yes');
    expect(sent.body).toEqual({
      model: 'gpt-5',
      stream: true,
      stream_options: { include_usage: true },
      reasoning_effort: 'high',
      max_tokens: 1024,
      temperature: 0.2,
      tools: [
        {
          type: 'function',
          function: {
            name: 'read_file',
            description: 'Read a file',
            parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
          },
        },
      ],
      messages: [
        { role: 'system', content: 'Be helpful.' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect this' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
          ],
        },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_prev', type: 'function', function: { name: 'ping', arguments: '{"ok":true}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'call_prev', content: 'pong' },
      ],
    });

    expect(events).toEqual([
      { type: 'reasoning', delta: 'Think...' },
      { type: 'text', delta: 'Hello ' },
      { type: 'text', delta: 'world' },
      { type: 'tool-call', call: { id: 'call_1', name: 'read_file', arguments: { path: '/tmp/a' } } },
      { type: 'tool-call', call: { id: 'call_bad', name: 'broken', arguments: { _raw: '{not-json' } } },
      { type: 'usage',
        usage: { input: 120, output: 45, cacheRead: 30, reasoning: 15 },
      },
      { type: 'done', stopReason: 'tool_calls' },
    ]);
  });

  it('tracks rawIndexRemap across reused tool_calls indices and chained collisions without concatenating subsequent id-less deltas', async () => {
    const provider = createOpenAiChatProvider(
      {
        id: 'openai-remap',
        name: 'OpenAI Remap',
        apiFormat: 'openai',
        baseUrl: 'https://remap.invalid/v1',
        apiKey: 'sk-test',
      },
      async () => {
        const sse = [
          // call_1 on index 0
          'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":"}}]}}]}\n\n',
          // call_2 reuses index 0 with new id, followed by id-less delta still using index 0
          'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_2","type":"function","function":{"name":"write_file","arguments":"{\\"path\\":"}}]}}]}\n\n',
          'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"/tmp/b\\"}"}}]}}]}\n\n',
          // call_3 also reuses index 0 (chained collision), followed by id-less delta using index 0
          'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_3","type":"function","function":{"name":"list_dir","arguments":"{\\"dir\\":"}}]}}]}\n\n',
          'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"/tmp\\"}"}}]}}]}\n\n',
          // Interleaved delta explicitly referencing call_1 via index 0 + id "call_1"
          'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"arguments":"\\"/tmp/a\\"}"}}]}}]}\n\n',
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
          'data: [DONE]\n\n',
        ];
        return new Response(streamFromChunks(sse), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    );

    const events = await collectEvents(
      provider.stream({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }),
    );
    const toolCalls = events.filter((e): e is Extract<StreamEvent, { type: 'tool-call' }> => e.type === 'tool-call');
    expect(toolCalls.map((e) => e.call)).toEqual([
      { id: 'call_1', name: 'read_file', arguments: { path: '/tmp/a' } },
      { id: 'call_2', name: 'write_file', arguments: { path: '/tmp/b' } },
      { id: 'call_3', name: 'list_dir', arguments: { dir: '/tmp' } },
    ]);
  });

  it('delays onToolCallStart until function name is complete (args start, new index, or finish_reason/[DONE]) without delaying SendToUser suppression', async () => {
    const runChunks = async (sseLines: string[]) => {
      const startedNames: Array<string | undefined> = [];
      const provider = createOpenAiChatProvider(
        {
          id: 'openai-fn-stream',
          name: 'OpenAI Fn Stream',
          apiFormat: 'openai',
          baseUrl: 'https://fn-stream.invalid/v1',
          apiKey: 'sk-test',
        },
        async () =>
          new Response(streamFromChunks(sseLines), {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          }),
      );
      const events = await collectEvents(
        provider.stream({
          model: 'gpt-5',
          messages: [{ role: 'user', content: 'hi' }],
          onToolCallStart: (name) => startedNames.push(name),
        }),
      );
      return { startedNames, events };
    };

    // 1. Multi-chunk non-SendToUser function name waits until arguments start (verified chunk-by-chunk)
    const liveStartedNames: Array<string | undefined> = [];
    let pushLiveChunk!: (chunk: string) => void;
    let closeLiveStream!: () => void;
    const liveProvider = createOpenAiChatProvider(
      {
        id: 'openai-fn-live',
        name: 'OpenAI Fn Live',
        apiFormat: 'openai',
        baseUrl: 'https://fn-live.invalid/v1',
        apiKey: 'sk-test',
      },
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              const enc = new TextEncoder();
              pushLiveChunk = (s: string) => controller.enqueue(enc.encode(s));
              closeLiveStream = () => controller.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
    );
    const liveEventsPromise = collectEvents(
      liveProvider.stream({
        model: 'gpt-5',
        messages: [{ role: 'user', content: 'hi' }],
        onToolCallStart: (name) => liveStartedNames.push(name),
      }),
    );
    await Promise.resolve();
    pushLiveChunk(
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"read_f","arguments":""}}]}}]}\n\n',
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(liveStartedNames).toEqual([]);
    pushLiveChunk(
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"ile","arguments":""}}]}}]}\n\n',
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(liveStartedNames).toEqual([]);
    pushLiveChunk(
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"path\\":\\"a\\"}"}}]}}]}\n\n',
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(liveStartedNames).toEqual(['read_file']);
    pushLiveChunk('data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    pushLiveChunk('data: [DONE]\n\n');
    closeLiveStream();
    const liveEvents = await liveEventsPromise;
    expect(liveEvents.some((e) => e.type === 'tool-call' && e.call.name === 'read_file')).toBe(true);

    // 2. Multi-chunk SendToUser emits full 'SendToUser' as soon as arguments begin
    const splitSendToUser = await runChunks([
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c2","type":"function","function":{"name":"SendTo","arguments":""}}]}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"User","arguments":""}}]}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"content\\":\\"hi\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    expect(splitSendToUser.startedNames).toEqual(['SendToUser']);

    // 3. SendToUser with empty args followed by index 1 emits 'SendToUser' (not index 1's name)
    const sendToUserBeforeSecondTool = await runChunks([
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c3","type":"function","function":{"name":"SendToUser","arguments":""}}]}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"c4","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\"a\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    expect(sendToUserBeforeSecondTool.startedNames).toEqual(['SendToUser']);

    // 4. Split function name with empty args finalized by finish_reason / [DONE]
    const emptyArgsFinishReason = await runChunks([
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c5","type":"function","function":{"name":"pin","arguments":""}}]}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"g"}}]}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    expect(emptyArgsFinishReason.startedNames).toEqual(['ping']);

    const emptyArgsDoneOnly = await runChunks([
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c6","type":"function","function":{"name":"pin","arguments":""}}]}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"g"}}]}}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    expect(emptyArgsDoneOnly.startedNames).toEqual(['ping']);
  });
});

describe('OpenAI Responses provider', () => {
  it('sends expected input/instructions and parses semantic SSE events', async () => {
    const { baseUrl, requests } = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const sse = [
        'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"Step 1. "}\n\n',
        'event: response.reasoning_text.delta\ndata: {"type":"response.reasoning_text.delta","delta":"Deep thought."}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Calling tool"}\n\n',
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":1,"item":{"id":"fc_1","type":"function_call","call_id":"call_r1","name":"search","arguments":""}}\n\n',
        'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_1","output_index":1,"delta":"{\\"q\\":"}\n\n',
        'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_1","output_index":1,"delta":"\\"rokbot\\"}"}\n\n',
        'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":1,"item":{"id":"fc_1","type":"function_call","call_id":"call_r1","name":"search"}}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":80,"output_tokens":22,"input_tokens_details":{"cached_tokens":10},"output_tokens_details":{"reasoning_tokens":7}}}}\n\n',
      ];
      for (const chunk of sse) res.write(chunk);
      res.end();
    });

    const provider = createOpenAiResponsesProvider({
      id: 'openai-resp',
      name: 'OpenAI Responses',
      apiFormat: 'openai-responses',
      baseUrl,
      apiKey: 'sk-resp',
    });

    const events = await collectEvents(
      provider.stream({
        model: 'o3',
        effort: 'medium',
        tools: [
          {
            name: 'search',
            description: 'Search docs',
            parameters: { type: 'object', properties: { q: { type: 'string' } } },
          },
        ],
        messages: [
          { role: 'system', content: 'System instruction' },
          { role: 'user', content: 'Find rokbot' },
          {
            role: 'assistant',
            content: 'Let me check',
            toolCalls: [{ id: 'call_0', name: 'init', arguments: {} }],
          },
          { role: 'tool', toolCallId: 'call_0', name: 'init', content: 'ready' },
        ],
      }),
    );

    expect(requests[0]!.url).toBe('/v1/responses');
    expect(requests[0]!.headers.authorization).toBe('Bearer sk-resp');
    expect(requests[0]!.body).toEqual({
      model: 'o3',
      stream: true,
      instructions: 'System instruction',
      reasoning: { effort: 'medium' },
      tools: [
        {
          type: 'function',
          name: 'search',
          description: 'Search docs',
          parameters: { type: 'object', properties: { q: { type: 'string' } } },
        },
      ],
      input: [
        { type: 'message', role: 'user', content: 'Find rokbot' },
        { type: 'message', role: 'assistant', content: 'Let me check' },
        { type: 'function_call', call_id: 'call_0', name: 'init', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_0', output: 'ready' },
      ],
    });

    expect(events).toEqual([
      { type: 'reasoning', delta: 'Step 1. ' },
      { type: 'reasoning', delta: 'Deep thought.' },
      { type: 'text', delta: 'Calling tool' },
      { type: 'tool-call', call: { id: 'call_r1', name: 'search', arguments: { q: 'rokbot' } } },
      { type: 'usage', usage: { input: 80, output: 22, cacheRead: 10, reasoning: 7 } },
      { type: 'done', stopReason: 'tool_calls' },
    ]);
  });
});

describe('Anthropic Messages provider', () => {
  it('sends Anthropic headers/body and parses thinking, text, tool_use, and usage', async () => {
    const { baseUrl, requests } = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const sse = [
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":50,"cache_read_input_tokens":12,"cache_creation_input_tokens":5,"output_tokens":1}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Hmm"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Answer"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"calc","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"x\\":"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"42}"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":33}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ];
      for (const chunk of sse) res.write(chunk);
      res.end();
    });

    const provider = createAnthropicProvider({
      id: 'anthropic-main',
      name: 'Anthropic',
      apiFormat: 'anthropic',
      baseUrl,
      apiKey: 'sk-ant-test',
    });

    const events = await collectEvents(
      provider.stream({
        model: 'claude-sonnet-4-5',
        effort: 'low',
        tools: [
          {
            name: 'calc',
            description: 'Calculate',
            parameters: { type: 'object', properties: { x: { type: 'number' } } },
          },
        ],
        messages: [
          { role: 'system', content: 'Sys prompt' },
          {
            role: 'user',
            content: 'Solve',
            images: [{ mimeType: 'image/jpeg', base64: 'BBBB' }],
          },
          {
            role: 'assistant',
            content: 'Working',
            toolCalls: [{ id: 'toolu_0', name: 'echo', arguments: { v: 1 } }],
          },
          { role: 'tool', toolCallId: 'toolu_0', name: 'echo', content: '1' },
          { role: 'tool', toolCallId: 'toolu_0b', name: 'echo', content: 'err', isError: true },
        ],
      }),
    );

    const sent = requests[0]!;
    expect(sent.url).toBe('/v1/messages');
    expect(sent.headers['x-api-key']).toBe('sk-ant-test');
    expect(sent.headers['anthropic-version']).toBe('2023-06-01');
    expect(sent.body).toEqual({
      model: 'claude-sonnet-4-5',
      stream: true,
      max_tokens: 6144,
      system: 'Sys prompt',
      thinking: { type: 'enabled', budget_tokens: 2048 },
      tools: [
        {
          name: 'calc',
          description: 'Calculate',
          input_schema: { type: 'object', properties: { x: { type: 'number' } } },
        },
      ],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BBBB' } },
            { type: 'text', text: 'Solve' },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Working' },
            { type: 'tool_use', id: 'toolu_0', name: 'echo', input: { v: 1 } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_0', content: '1' },
            { type: 'tool_result', tool_use_id: 'toolu_0b', content: 'err', is_error: true },
          ],
        },
      ],
    });

    expect(events).toEqual([
      { type: 'reasoning', delta: 'Hmm' },
      { type: 'text', delta: 'Answer' },
      { type: 'tool-call', call: { id: 'toolu_1', name: 'calc', arguments: { x: 42 } } },
      { type: 'usage', usage: { input: 67, output: 33, cacheRead: 12, cacheWrite: 5 } },
      { type: 'done', stopReason: 'tool_calls' },
    ]);
  });
});

describe('Errors, abort, and createProvider registry', () => {
  it('maps 429 and 500 to retryable ProviderError and 400 to non-retryable ProviderError', async () => {
    let nextStatus = 429;
    let nextBody = JSON.stringify({ error: { message: 'rate limited' } });
    const { baseUrl } = await startServer((_req, res) => {
      res.writeHead(nextStatus, { 'content-type': 'application/json' });
      res.end(nextBody);
    });

    const provider = createProvider({
      id: 'p-err',
      name: 'Err',
      apiFormat: 'openai',
      baseUrl,
      apiKey: 'k',
    });

    await expect(collectEvents(provider.stream({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }))).rejects.toMatchObject({
      name: 'ProviderError',
      status: 429,
      retryable: true,
      providerId: 'p-err',
      message: 'rate limited',
    });

    nextStatus = 500;
    nextBody = JSON.stringify({ error: { message: 'server exploded' } });
    await expect(collectEvents(provider.stream({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }))).rejects.toMatchObject({
      name: 'ProviderError',
      status: 500,
      retryable: true,
      providerId: 'p-err',
      message: 'server exploded',
    });

    nextStatus = 400;
    nextBody = JSON.stringify({ error: { message: 'bad request' } });
    try {
      await collectEvents(provider.stream({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }));
      expect.unreachable('expected 400 to throw');
    } catch (e) {
      expect(e).toBeInstanceOf(ProviderError);
      const pe = e as ProviderError;
      expect(pe.status).toBe(400);
      expect(pe.retryable).toBe(false);
      expect(pe.providerId).toBe('p-err');
      expect(pe.message).toBe('bad request');
    }
  });

  it('finishes quietly with done:cancelled when aborted mid-stream or pre-aborted', async () => {
    const { baseUrl } = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"index":0,"delta":{"content":"part1"}}]}\n\n');
      // Keep socket open until client aborts
    });

    const provider = createProvider({
      id: 'p-abort',
      name: 'Abort',
      apiFormat: 'openai',
      baseUrl,
    });

    const preController = new AbortController();
    preController.abort();
    const preEvents = await collectEvents(
      provider.stream({
        model: 'm',
        messages: [{ role: 'user', content: 'hi' }],
        signal: preController.signal,
      }),
    );
    expect(preEvents).toEqual([{ type: 'done', stopReason: 'cancelled' }]);

    const midController = new AbortController();
    const collected: StreamEvent[] = [];
    for await (const ev of provider.stream({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      signal: midController.signal,
    })) {
      collected.push(ev);
      if (ev.type === 'text') {
        midController.abort();
      }
    }
    expect(collected).toEqual([
      { type: 'text', delta: 'part1' },
      { type: 'done', stopReason: 'cancelled' },
    ]);
  });

  it('throws on demo format in createProvider', () => {
    expect(() =>
      createProvider({
        id: 'demo',
        name: 'Demo',
        apiFormat: 'demo',
        baseUrl: 'http://localhost',
      }),
    ).toThrow(/demo/i);
  });
});
