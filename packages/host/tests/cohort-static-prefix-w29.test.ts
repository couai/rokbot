import { describe, expect, it } from 'vitest';
import {
  computeCodexSessionId,
  computeCohortPromptCacheKey,
  extractStaticSystemPrompt,
} from '../src/kernel/providers/canonical-json.js';
import { createOpenAiChatProvider } from '../src/kernel/providers/openai-chat.js';
import { createOpenAiResponsesProvider } from '../src/kernel/providers/openai-responses.js';
import type { FetchLike, StreamEvent } from '../src/kernel/providers/types.js';

interface CapturedRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

async function drainEvents(iter: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

function makeFakeFetch(captured: CapturedRequest[], opts?: { failFirstOpenRouterCacheControl?: boolean }): FetchLike {
  let openRouterFailedOnce = false;
  return (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    if (init?.headers && typeof init.headers === 'object') {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headers[k.toLowerCase()] = v;
      }
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    captured.push({ url, headers, body });

    if (opts?.failFirstOpenRouterCacheControl && !openRouterFailedOnce) {
      openRouterFailedOnce = true;
      return new Response(
        JSON.stringify({ error: { message: 'Unsupported parameter: cache_control', param: 'cache_control' } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    }

    const sse = url.includes('/responses')
      ? `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n`
      : `data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as FetchLike;
}

describe('cohort static prefix slicing via cachePrefixLength (w29)', () => {
  const sharedStaticPrefix = [
    'You are RokBot, a concise engineering assistant.',
    'Keep answers grounded in verified repository state and tool outputs.',
    'Policy block: '.padEnd(560, 'X'),
  ].join('\n\n');

  const botASuffix = '\n\n## Profile\nbot-alpha\nwsRoot: /tmp/bots/alpha\nLocal date: 2026-12-30';
  const botBSuffix = '\n\n## Profile\nbot-beta\nwsRoot: /tmp/bots/beta\nLocal date: 2026-12-31';

  it('extractStaticSystemPrompt respects cachePrefixLength and ignores trailing per-bot/date suffixes', () => {
    const botASys = `${sharedStaticPrefix}${botASuffix}`;
    const botBSys = `${sharedStaticPrefix}${botBSuffix}`;

    expect(
      extractStaticSystemPrompt([
        { role: 'system', content: botASys, cachePrefixLength: sharedStaticPrefix.length },
        { role: 'system', content: 'Runtime context delta', volatileTail: true },
        { role: 'user', content: 'hi' },
      ]),
    ).toBe(sharedStaticPrefix);

    expect(
      extractStaticSystemPrompt([
        { role: 'system', content: botBSys, cachePrefixLength: sharedStaticPrefix.length },
        { role: 'user', content: 'hello' },
      ]),
    ).toBe(sharedStaticPrefix);

    // Invalid/boundary cachePrefixLength falls back to full content safely.
    expect(extractStaticSystemPrompt([{ role: 'system', content: 'abc', cachePrefixLength: 0 }])).toBe('abc');
    expect(extractStaticSystemPrompt([{ role: 'system', content: 'abc', cachePrefixLength: -5 }])).toBe('abc');
    expect(extractStaticSystemPrompt([{ role: 'system', content: 'abc', cachePrefixLength: 3 }])).toBe('abc');
    expect(extractStaticSystemPrompt([{ role: 'system', content: 'abc', cachePrefixLength: 99 }])).toBe('abc');
    expect(extractStaticSystemPrompt([{ role: undefined, content: undefined }])).toBe('');
  });

  it('keeps OpenAI Chat and Responses cohort prompt_cache_key and session-id identical across bots and days', async () => {
    const captured: CapturedRequest[] = [];
    const fakeFetch = makeFakeFetch(captured);
    const botASys = `${sharedStaticPrefix}${botASuffix}`;
    const botBSys = `${sharedStaticPrefix}${botBSuffix}`;
    const expectedChatCohortKey = computeCohortPromptCacheKey(
      'auto/deepseek-v4.1-flash',
      sharedStaticPrefix,
      { tenantKey: 'tenant-1' },
    );
    const expectedRespCohortKey = computeCohortPromptCacheKey(
      'gpt-6.3-astra',
      sharedStaticPrefix,
      { tenantKey: 'tenant-1' },
    );

    const chatProv = createOpenAiChatProvider(
      { id: 'relay-chat', name: 'Relay Chat', apiFormat: 'openai', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-test' },
      fakeFetch,
    );
    await drainEvents(
      chatProv.stream({
        model: 'auto/deepseek-v4.1-flash',
        promptCache: true,
        metadata: { agentId: 'bot-a', botId: 'bot-a', tenantKey: 'tenant-1' },
        messages: [
          { role: 'system', content: botASys, cachePrefixLength: sharedStaticPrefix.length },
          { role: 'user', content: 'Turn A' },
        ],
      }),
    );
    await drainEvents(
      chatProv.stream({
        model: 'auto/deepseek-v4.1-flash',
        promptCache: true,
        metadata: { agentId: 'bot-b', botId: 'bot-b', tenantKey: 'tenant-1' },
        messages: [
          { role: 'system', content: botBSys, cachePrefixLength: sharedStaticPrefix.length },
          { role: 'user', content: 'Turn B' },
        ],
      }),
    );

    expect(captured[0]!.body.prompt_cache_key).toBe(expectedChatCohortKey);
    expect(captured[1]!.body.prompt_cache_key).toBe(expectedChatCohortKey);
    expect(captured[0]!.headers['session-id']).toBe(expectedChatCohortKey);
    expect(captured[1]!.headers['session-id']).toBe(expectedChatCohortKey);
    // Full per-bot/date system message still goes on the wire.
    expect((captured[0]!.body.messages as Array<{ content: string }>)[0]!.content).toBe(botASys);
    expect((captured[1]!.body.messages as Array<{ content: string }>)[0]!.content).toBe(botBSys);

    const respProv = createOpenAiResponsesProvider(
      { id: 'relay-resp', name: 'Relay Resp', apiFormat: 'openai-responses', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-test' },
      fakeFetch,
    );
    await drainEvents(
      respProv.stream({
        model: 'gpt-6.3-astra',
        promptCache: true,
        metadata: { agentId: 'bot-a', botId: 'bot-a', tenantKey: 'tenant-1' },
        messages: [
          { role: 'system', content: botASys, cachePrefixLength: sharedStaticPrefix.length },
          { role: 'user', content: 'Resp A' },
        ],
      }),
    );
    await drainEvents(
      respProv.stream({
        model: 'gpt-6.3-astra',
        promptCache: true,
        metadata: { agentId: 'bot-b', botId: 'bot-b', tenantKey: 'tenant-1' },
        messages: [
          { role: 'system', content: botBSys, cachePrefixLength: sharedStaticPrefix.length },
          { role: 'user', content: 'Resp B' },
        ],
      }),
    );

    expect(captured[2]!.body.prompt_cache_key).toBe(expectedRespCohortKey);
    expect(captured[3]!.body.prompt_cache_key).toBe(expectedRespCohortKey);
    expect(captured[2]!.headers['session-id']).toBe(expectedRespCohortKey);
    expect(captured[3]!.headers['session-id']).toBe(expectedRespCohortKey);
    expect(captured[2]!.body.instructions).toBe(botASys);
    expect(captured[3]!.body.instructions).toBe(botBSys);

    // A short static prefix (<512) with a long per-bot suffix must NOT falsely use cohort sharing.
    const shortPrefix = 'Short static prefix.';
    const longSuffix = `\n\n${'wsRoot:/tmp/bot '.repeat(40)}`;
    await drainEvents(
      respProv.stream({
        model: 'gpt-6.3-astra',
        promptCache: true,
        metadata: { agentId: 'short-a', botId: 'short-a', tenantKey: 'tenant-1' },
        messages: [
          { role: 'system', content: `${shortPrefix}${longSuffix}A`, cachePrefixLength: shortPrefix.length },
          { role: 'user', content: 'Short A' },
        ],
      }),
    );
    await drainEvents(
      respProv.stream({
        model: 'gpt-6.3-astra',
        promptCache: true,
        metadata: { agentId: 'short-b', botId: 'short-b', tenantKey: 'tenant-1' },
        messages: [
          { role: 'system', content: `${shortPrefix}${longSuffix}B`, cachePrefixLength: shortPrefix.length },
          { role: 'user', content: 'Short B' },
        ],
      }),
    );
    expect(captured[4]!.body.prompt_cache_key).not.toBe(captured[5]!.body.prompt_cache_key);
  });

  it('keeps Codex OAuth session-id / prompt_cache_key identical across date changes when cachePrefixLength is set', async () => {
    const captured: CapturedRequest[] = [];
    const fakeFetch = makeFakeFetch(captured);
    const codexProv = createOpenAiResponsesProvider(
      {
        id: 'codex-oauth',
        name: 'Codex OAuth',
        apiFormat: 'openai-responses',
        baseUrl: 'https://chatgpt.com/backend-api/codex',
        apiKey: 'sk-oauth-test',
        authMode: 'oauth',
      },
      fakeFetch,
    );

    const day1Sys = `${sharedStaticPrefix}\n\n## Profile\nbot-main\nwsRoot: /ws\nLocal date: 2026-12-30`;
    const day2Sys = `${sharedStaticPrefix}\n\n## Profile\nbot-main\nwsRoot: /ws\nLocal date: 2026-12-31`;
    const expectedSessionId = computeCodexSessionId('gpt-6.3-astra', sharedStaticPrefix, 'First turn', {
      agentId: 'conv-main',
      botId: 'bot-main',
    });

    await drainEvents(
      codexProv.stream({
        model: 'gpt-6.3-astra',
        promptCache: true,
        metadata: { agentId: 'conv-main', botId: 'bot-main', tenantKey: 'tenant-1' },
        messages: [
          { role: 'system', content: day1Sys, cachePrefixLength: sharedStaticPrefix.length },
          { role: 'user', content: 'First turn' },
        ],
      }),
    );
    await drainEvents(
      codexProv.stream({
        model: 'gpt-6.3-astra',
        promptCache: true,
        metadata: { agentId: 'conv-main', botId: 'bot-main', tenantKey: 'tenant-1' },
        messages: [
          { role: 'system', content: day2Sys, cachePrefixLength: sharedStaticPrefix.length },
          { role: 'user', content: 'First turn' },
          { role: 'assistant', content: 'ok' },
          { role: 'user', content: 'Next day turn' },
        ],
      }),
    );

    expect(captured[0]!.body.prompt_cache_key).toBe(expectedSessionId);
    expect(captured[1]!.body.prompt_cache_key).toBe(expectedSessionId);
    expect(captured[0]!.headers['session-id']).toBe(expectedSessionId);
    expect(captured[1]!.headers['session-id']).toBe(expectedSessionId);
    expect(captured[0]!.headers['session_id']).toBe(expectedSessionId);
    expect(captured[1]!.headers['session_id']).toBe(expectedSessionId);
    // Developer prompt still carries each day's full system prompt.
    expect((captured[0]!.body.input as Array<{ role: string; content: string }>)[0]).toEqual({
      type: 'message',
      role: 'developer',
      content: day1Sys,
    });
    expect((captured[1]!.body.input as Array<{ role: string; content: string }>)[0]).toEqual({
      type: 'message',
      role: 'developer',
      content: day2Sys,
    });
  });

  it('splits OpenRouter system message at cachePrefixLength with cache_control only on the static prefix block', async () => {
    const captured: CapturedRequest[] = [];
    const fakeFetch = makeFakeFetch(captured);
    const openRouterProv = createOpenAiChatProvider(
      {
        id: 'or',
        name: 'OpenRouter',
        apiFormat: 'openai',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'sk-or',
      },
      fakeFetch,
    );

    const fullSys = `${sharedStaticPrefix}${botASuffix}`;
    await drainEvents(
      openRouterProv.stream({
        model: 'anthropic/claude-sonnet-4',
        promptCache: true,
        metadata: { agentId: 'bot-or', botId: 'bot-or', tenantKey: 'tenant-1' },
        messages: [
          { role: 'system', content: fullSys, cachePrefixLength: sharedStaticPrefix.length },
          { role: 'system', content: 'Volatile tail', volatileTail: true },
          { role: 'user', content: 'Analyze this' },
        ],
      }),
    );

    const msgs = captured[0]!.body.messages as Array<{ role: string; content: unknown }>;
    expect(msgs[0]).toEqual({
      role: 'system',
      content: [
        { type: 'text', text: sharedStaticPrefix, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: botASuffix },
      ],
    });
    // User message still receives the 2nd ephemeral breakpoint on the combined user text block.
    expect(msgs[1]).toEqual({
      role: 'user',
      content: [
        {
          type: 'text',
          text: '<system-reminder>\nVolatile tail\n</system-reminder>\n\nAnalyze this',
          cache_control: { type: 'ephemeral' },
        },
      ],
    });

    // Without cachePrefixLength, OpenRouter keeps single-block system cache_control and strips cleanly on 400.
    const fallbackCaptured: CapturedRequest[] = [];
    const fallbackProv = createOpenAiChatProvider(
      {
        id: 'or-fallback',
        name: 'OpenRouter',
        apiFormat: 'openai',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'sk-or',
      },
      makeFakeFetch(fallbackCaptured, { failFirstOpenRouterCacheControl: true }),
    );
    await drainEvents(
      fallbackProv.stream({
        model: 'google/gemini-2.5-pro',
        promptCache: true,
        messages: [
          { role: 'system', content: fullSys, cachePrefixLength: sharedStaticPrefix.length },
          { role: 'user', content: 'Hello' },
        ],
      }),
    );
    expect(fallbackCaptured).toHaveLength(2);
    expect((fallbackCaptured[0]!.body.messages as Array<{ content: unknown }>)[0]!.content).toEqual([
      { type: 'text', text: sharedStaticPrefix, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: botASuffix },
    ]);
    expect((fallbackCaptured[1]!.body.messages as Array<{ content: unknown }>)[0]!.content).toBe(fullSys);
  });
});
