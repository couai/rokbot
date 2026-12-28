import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EffortLevelSchema } from '@rokbot/protocol';
import { createAnthropicProvider } from '../src/kernel/providers/anthropic.js';
import { fetchCursorModels } from '../src/kernel/providers/cursor-adapter.js';
import { effortLevels, resolveModelCapabilities, supportedClaudeEffort } from '../src/kernel/providers/model-policy.js';
import { createOpenAiChatProvider } from '../src/kernel/providers/openai-chat.js';
import { driveSseStream, extractErrorEnvelope, pickErrorMessage } from '../src/kernel/providers/sse-lines.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('Community fixes: reasoning efforts, high-effort preservation & streaming throttling', () => {
  it('supports extended effort tiers (none, ultra, persistent) in schema and model policy', () => {
    for (const effort of ['default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'auto']) {
      expect(EffortLevelSchema.parse(effort)).toBe(effort);
    }
    expect(resolveModelCapabilities('gpt-6.3-astra').efforts).toEqual([
      'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent',
    ]);
    expect(resolveModelCapabilities('gpt-6.2-sol').efforts).toEqual([
      'low', 'medium', 'high', 'xhigh', 'max', 'ultra',
    ]);
    expect(resolveModelCapabilities('gpt-5.6-luna').efforts).toEqual([
      'low', 'medium', 'high', 'xhigh', 'max', 'ultra',
    ]);
    expect(resolveModelCapabilities('gpt-5.4').efforts).toEqual([
      'none', 'low', 'medium', 'high', 'xhigh',
    ]);
  });

  it('enriches existing profiles on syncCatalog even when autoImportChatProfiles is false and preserves high/ultra/persistent', async () => {
    const dir = mkTempDir('rokbot-effort-sync-');
    const mockFetch = (async (url: string | URL) => {
      if (String(url).includes('/models')) {
        return new Response(
          JSON.stringify({
            models: [
              {
                slug: 'gpt-6.3-astra',
                display_name: 'GPT-6.3 Astra',
                visibility: 'list',
                context_window: 1_000_000,
                supported_reasoning_levels: [
                  { effort: 'low' },
                  { effort: 'medium' },
                  { effort: 'high' },
                  { effort: 'xhigh' },
                  { effort: 'max' },
                  { effort: 'ultra' },
                  { effort: 'persistent' },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const server: HostServer = createHostServer({
      dataDir: dir,
      port: 0,
      forceDemoLlm: false,
      fetchImpl: mockFetch,
    });
    cleanups.push(() => server.stop());
    server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });

    // Seed with the legacy 4-effort array.
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [
          {
            id: 'prov-codex',
            name: 'ChatGPT Codex',
            apiFormat: 'openai-responses',
            baseUrl: 'https://chatgpt.com/backend-api/codex',
            apiKey: 'sk-test-token',
          },
        ],
        profiles: [
          {
            id: 'prof-astra',
            name: 'GPT-6.3 Astra',
            providerId: 'prov-codex',
            model: 'gpt-6.3-astra',
            efforts: ['default', 'low', 'medium', 'high'],
            contextWindowTokens: 128_000,
            summaryThresholdTokens: 96_000,
          },
        ],
        defaultRoute: { profileId: 'prof-astra', effort: 'high', fallbacks: [] },
        botRoutes: {
          main: { profileId: 'prof-astra', effort: 'ultra', fallbacks: [] },
        },
        scenarioRoutes: {},
      },
      'ok',
      null,
    );

    const syncRes = await server.router.syncCatalog({
      providerId: 'prov-codex',
      autoImportChatProfiles: false,
    });
    expect(syncRes.ok).toBe(true);
    expect(syncRes.profilesUpdated).toBe(true);

    const pub = server.router.getPublicResponse(true);
    const prof = pub.config.profiles.find((p) => p.id === 'prof-astra');
    expect(prof?.efforts).toEqual([
      'default', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent',
    ]);
    expect(prof?.contextWindowTokens).toBe(1_000_000);

    const cands = server.router.resolveCandidates('main');
    expect(cands[0]?.effort).toBe('ultra');
    expect(cands[0]?.efforts).toContain('persistent');
  });

  it('does not strip explicit effort on unrelated HTTP 400 parameter errors in router', async () => {
    const dir = mkTempDir('rokbot-effort-strip-');
    const seenEfforts: Array<string | undefined> = [];
    let attempt = 0;

    const mockFetch = (async (_url: string | URL, init?: RequestInit) => {
      attempt += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { reasoning?: { effort?: string } };
      seenEfforts.push(body.reasoning?.effort);
      if (attempt === 1) {
        return new Response(
          JSON.stringify({ error: { message: 'Invalid parameter: tool_choice mismatch' } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        'event: response.completed\ndata: {"type":"response.completed","response":{"output":[],"usage":{"input_tokens":5,"output_tokens":1}}}\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof fetch;

    const server: HostServer = createHostServer({
      dataDir: dir,
      port: 0,
      forceDemoLlm: false,
      fetchImpl: mockFetch,
    });
    cleanups.push(() => server.stop());
    server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [
          {
            id: 'prov-resp',
            name: 'Responses',
            apiFormat: 'openai-responses',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-test',
          },
        ],
        profiles: [
          {
            id: 'prof-resp',
            name: 'GPT-6.3 Astra',
            providerId: 'prov-resp',
            model: 'gpt-6.3-astra',
            efforts: ['default', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
          },
        ],
        defaultRoute: { profileId: 'prof-resp', effort: 'high', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );

    const iter = server.router.streamWithFallback('main', {
      messages: [{ role: 'user', content: 'hi' }],
    });
    await expect(async () => {
      for await (const _ev of iter) {
        // drain
      }
    }).rejects.toThrow(/tool_choice mismatch/i);
    // Router must NOT retry with effort stripped to 'default' for an unrelated 400 error.
    expect(seenEfforts).toEqual(['high']);
  });

  it('throttles rapid Host streaming updates, coalesces EventBus buffer, and indexes FTS5 once on finalization', async () => {
    const dir = mkTempDir('rokbot-stream-throttle-');
    const tokens = Array.from({ length: 40 }, (_, i) => `chunk${i} `);
    const mockFetch = (async () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const tok of tokens) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  choices: [{ delta: { content: tok }, finish_reason: null }],
                })}\n\n`,
              ),
            );
          }
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                choices: [{ delta: {}, finish_reason: 'stop' }],
                usage: { prompt_tokens: 20, completion_tokens: 40 },
              })}\n\n`,
            ),
          );
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as typeof fetch;

    const server: HostServer = createHostServer({
      dataDir: dir,
      port: 0,
      forceDemoLlm: false,
      fetchImpl: mockFetch,
    });
    cleanups.push(() => server.stop());
    const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    server.db.setHostSettings(admin.id, 'admin', { streamingReplies: true });
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [
          {
            id: 'prov-s',
            name: 'StreamMock',
            apiFormat: 'openai',
            baseUrl: 'https://mock-stream.example.com/v1',
            apiKey: 'sk-test',
          },
        ],
        profiles: [
          {
            id: 'prof-s',
            name: 'StreamModel',
            providerId: 'prov-s',
            model: 'mock-stream',
            efforts: ['default', 'low', 'medium', 'high'],
          },
        ],
        defaultRoute: { profileId: 'prof-s', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );

    const origPublish = server.bus.publish.bind(server.bus);
    let streamingUpdatedEvents = 0;
    server.bus.publish = (channel, payload, opts) => {
      if (
        channel === 'transcript' &&
        payload &&
        typeof payload === 'object' &&
        (payload as { type?: string }).type === 'updated' &&
        (payload as { entry?: { streaming?: boolean } }).entry?.streaming === true
      ) {
        streamingUpdatedEvents += 1;
      }
      return origPublish(channel, payload, opts);
    };

    const origIndex = server.db.search.indexTranscriptEntry.bind(server.db.search);
    const indexedStates: Array<boolean | undefined> = [];
    server.db.search.indexTranscriptEntry = (agentId, entry) => {
      if (entry.kind === 'send-message') {
        indexedStates.push((entry as { streaming?: boolean }).streaming);
      }
      return origIndex(agentId, entry);
    };

    server.kernel.sendPrompt({
      agentId: 'main',
      userId: admin.id,
      clientNonce: 'throttle-1',
      prompt: 'Stream fast',
    });
    await server.kernel.drainAgent('main');

    // 40 rapid deltas in one burst must be coalesced drastically below 40 SSE updated events.
    expect(streamingUpdatedEvents).toBeLessThan(10);
    // Search index must NOT run on streaming=true entries; only once on streaming=false finalization.
    expect(indexedStates).toEqual([false]);

    const entries = server.db.getTranscriptTail('main', undefined, 20).entries;
    const reply = entries.find((e) => e.kind === 'send-message') as {
      streaming?: boolean;
      message?: { content?: string };
    };
    expect(reply.streaming).toBe(false);
    expect(reply.message?.content?.trim()).toBe(tokens.join('').trim());
  });
});

describe('Cross-OAuth provider audit regression tests', () => {
  it('driveSseStream strips case-insensitive Accept: application/json and unwraps array-wrapped Gemini JSON errors', async () => {
    let seenHeaders: Record<string, string> = {};
    const okFetch = (async (_url: string, init: RequestInit) => {
      seenHeaders = { ...(init.headers as Record<string, string>) };
      const enc = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode('data: {"ok":true}\n\n'));
          c.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as typeof fetch;

    const decoder = {
      finished: false,
      push: () => [],
      finish: () => ({ events: [], stopReason: 'stop' as const }),
    };
    const gen = driveSseStream(
      {
        providerId: 'test',
        fetchImpl: okFetch,
        url: 'https://api.example.com/v1/stream',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json; charset=utf-8' },
        payload: { model: 'm' },
      },
      decoder,
    );
    for await (const _ev of gen) {
      // drain
    }
    expect(seenHeaders.accept).toBe('text/event-stream');
    expect(seenHeaders.Accept).toBeUndefined();
    expect(seenHeaders['Content-Type']).toBe('application/json; charset=utf-8');
    expect(seenHeaders['content-type']).toBeUndefined();

    const geminiErr = JSON.stringify([
      { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded for gemini' } },
    ]);
    expect(pickErrorMessage(JSON.parse(geminiErr))).toBe('Quota exceeded for gemini');
    const env = extractErrorEnvelope(geminiErr, 429);
    expect(env.message).toBe('Quota exceeded for gemini');
    expect(env.details.code).toBe('429');
  });

  it('supportedClaudeEffort and Anthropic provider map ultra/persistent down to max/32000 and effortLevels covers Gemini & Qwen', async () => {
    expect(supportedClaudeEffort('ultra', ['low', 'medium', 'high', 'max'])).toBe('max');
    expect(supportedClaudeEffort('persistent', ['low', 'medium', 'high', 'xhigh', 'max'])).toBe('max');
    expect(supportedClaudeEffort('ultra', ['low', 'medium', 'high'])).toBe('high');

    expect(effortLevels('gemini-2.5-pro')).toEqual(['low', 'medium', 'high']);
    expect(effortLevels('gemini-2.5-flash')).toEqual(['none', 'low', 'medium', 'high']);
    expect(effortLevels('gemini-3.0-pro')).toEqual(['minimal', 'low', 'medium', 'high']);
    expect(effortLevels('qwen3-coder-plus')).toEqual(['none', 'low', 'medium', 'high']);
    expect(effortLevels('qwq-plus')).toEqual(['none', 'low', 'medium', 'high']);

    const capturedBodies: Array<Record<string, unknown>> = [];
    const mockFetch = (async (_url: string, init: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>);
      const enc = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
          c.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;

    const provider = createAnthropicProvider(
      {
        id: 'prov-claude',
        name: 'Claude',
        apiFormat: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        apiKey: 'sk-ant-oat-test',
        authMode: 'oauth',
      },
      mockFetch,
    );

    // Adaptive model (Claude 4.6): ultra -> max
    for await (const _ev of provider.stream({
      model: 'claude-sonnet-4-6',
      effort: 'ultra',
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      // drain
    }
    expect((capturedBodies[0]?.output_config as { effort?: string } | undefined)?.effort).toBe('max');

    // Budget model (Claude 3.7): persistent -> 32000 (not 2048)
    for await (const _ev of provider.stream({
      model: 'claude-3-7-sonnet-20250219',
      effort: 'persistent',
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      // drain
    }
    expect((capturedBodies[1]?.thinking as { budget_tokens?: number } | undefined)?.budget_tokens).toBe(32000);
  });

  it('GitHub Copilot sends X-Initiator, Copilot-Vision-Request, session headers, and copilot_cache_control with 400 fallback', async () => {
    const seen: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];
    let attempt = 0;
    const mockFetch = (async (_url: string, init: RequestInit) => {
      attempt += 1;
      seen.push({
        headers: { ...(init.headers as Record<string, string>) },
        body: JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>,
      });
      if (attempt === 2) {
        return new Response(
          JSON.stringify({ error: { message: 'Unknown parameter: copilot_cache_control', param: 'copilot_cache_control' } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }
      const enc = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
          c.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;

    const copilot = createOpenAiChatProvider(
      {
        id: 'prov-copilot',
        name: 'GitHub Copilot',
        apiFormat: 'openai',
        baseUrl: 'https://api.githubcopilot.com',
        apiKey: 'tid=test',
        authMode: 'oauth',
        oauthProviderId: 'github-copilot',
        headers: { Accept: 'application/json' },
      },
      mockFetch,
    );

    // Turn 1: user turn with image on Claude model
    for await (const _ev of copilot.stream({
      model: 'claude-sonnet-4',
      promptCache: true,
      metadata: { agentId: 'bot-1' },
      tools: [{ name: 'read', description: 'Read file', parameters: { type: 'object' } }],
      messages: [
        { role: 'system', content: 'You are helpful.' },
        {
          role: 'user',
          content: 'Look at this',
          images: [{ mimeType: 'image/png', base64: 'AAAA' }],
        },
      ],
    })) {
      // drain
    }
    expect(seen[0]?.headers.accept).toBe('text/event-stream');
    expect(seen[0]?.headers['X-Initiator']).toBe('user');
    expect(seen[0]?.headers['Copilot-Vision-Request']).toBe('true');
    expect(seen[0]?.headers['X-Request-Id']).toBeTruthy();
    expect(seen[0]?.headers['X-Interaction-Id']).toBeTruthy();
    expect(seen[0]?.headers['session-id']).toBe(seen[0]?.headers['X-Interaction-Id']);
    expect(seen[0]?.body.prompt_cache_key).toBeUndefined();
    const msgs1 = seen[0]?.body.messages as Array<Record<string, unknown>>;
    expect(msgs1[0]?.copilot_cache_control).toEqual({ type: 'ephemeral' });
    expect(msgs1[1]?.copilot_cache_control).toEqual({ type: 'ephemeral' });
    const tools1 = seen[0]?.body.tools as Array<Record<string, unknown>>;
    expect(tools1[0]?.copilot_cache_control).toEqual({ type: 'ephemeral' });

    // Turn 2: agent/tool continuation triggers 400 rejecting copilot_cache_control -> retries cleanly without it
    for await (const _ev of copilot.stream({
      model: 'claude-sonnet-4',
      promptCache: true,
      metadata: { agentId: 'bot-1' },
      messages: [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'Run tool' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'tc1', name: 'read', arguments: {} }] },
        { role: 'tool', toolCallId: 'tc1', name: 'read', content: 'ok' },
      ],
    })) {
      // drain
    }
    expect(seen[1]?.headers['X-Initiator']).toBe('agent');
    expect(seen[2]?.headers['X-Initiator']).toBe('agent');
    const msgsRetry = seen[2]?.body.messages as Array<Record<string, unknown>>;
    expect(msgsRetry.some((m) => m.copilot_cache_control !== undefined)).toBe(false);
  });

  it('Qwen Portal OAuth sends X-DashScope headers and session-id via ModelRouter', async () => {
    const dir = mkTempDir('rokbot-qwen-oauth-');
    let seenHeaders: Record<string, string> = {};
    const mockFetch = (async (_url: string | URL, init?: RequestInit) => {
      seenHeaders = { ...(init?.headers as Record<string, string>) };
      const enc = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
          c.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;

    const server: HostServer = createHostServer({
      dataDir: dir,
      port: 0,
      forceDemoLlm: false,
      fetchImpl: mockFetch,
    });
    cleanups.push(() => server.stop());
    server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });

    const { providerId } = server.modelOAuth.upsertExternalPluginAccount({
      oauthProviderId: 'qwen-portal',
      providerDisplayName: 'Qwen Portal',
      providerBaseUrl: 'https://portal.qwen.ai/v1',
      apiFormat: 'openai',
      accessToken: 'qwen-tok-123',
      expiresAtMs: Date.now() + 3600_000,
      defaultModels: ['qwen3-coder-plus'],
    });
    server.db.mutateModelConfig((cfg) => {
      const prof = cfg.profiles.find((p) => p.providerId === providerId)!;
      cfg.defaultRoute = { profileId: prof.id, effort: 'default', fallbacks: [] };
      return { config: cfg };
    });

    for await (const _ev of server.router.streamWithFallback('main', {
      messages: [{ role: 'user', content: 'hello' }],
      metadata: { agentId: 'main' },
    })) {
      // drain
    }
    expect(seenHeaders['X-DashScope-AuthType']).toBe('qwen-oauth');
    expect(seenHeaders['X-DashScope-CacheControl']).toBe('enable');
    expect(seenHeaders['X-DashScope-UserAgent']).toContain('QwenCode/');
    expect(seenHeaders['session-id']).toBeTruthy();
    expect(seenHeaders.accept).toBe('text/event-stream');
  });

  it('Cursor sends x-magpie-cursor-session and preserves extended effort tiers from catalog', async () => {
    let seenHeaders: Record<string, string> = {};
    const mockFetch = (async (_url: string, init: RequestInit) => {
      seenHeaders = { ...(init.headers as Record<string, string>) };
      const enc = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
          c.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;

    const cursor = createOpenAiChatProvider(
      {
        id: 'prov-cursor',
        name: 'Cursor',
        apiFormat: 'openai',
        baseUrl: 'https://api2.cursor.sh',
        apiKey: 'cursor-tok',
        authMode: 'oauth',
        oauthProviderId: 'cursor',
      },
      mockFetch,
    );
    for await (const _ev of cursor.stream({
      model: 'gpt-6.3-astra',
      promptCache: true,
      metadata: { agentId: 'agent-cursor' },
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      // drain
    }
    expect(seenHeaders['x-magpie-cursor-session']).toBeTruthy();

    const modelFetch = (async (url: string) => {
      if (url.includes('AvailableModels')) {
        return new Response(
          JSON.stringify({
            models: [{ modelId: 'gpt-6.3-astra', clientDisplayName: 'GPT-6.3 Astra' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ usableModels: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const cursorModels = await fetchCursorModels('cursor-tok', { fetchImpl: modelFetch });
    const astra = cursorModels.find((m) => m.id === 'gpt-6.3-astra');
    expect(astra?.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
  });

  it('Google Gemini OpenAI-compat omits prompt_cache_key', async () => {
    let seenBody: Record<string, unknown> = {};
    const mockFetch = (async (_url: string, init: RequestInit) => {
      seenBody = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
      const enc = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
          c.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;

    const gemini = createOpenAiChatProvider(
      {
        id: 'prov-gemini',
        name: 'Gemini',
        apiFormat: 'openai',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        apiKey: 'gem-tok',
        authMode: 'oauth',
        oauthProviderId: 'google-gemini',
      },
      mockFetch,
    );
    for await (const _ev of gemini.stream({
      model: 'gemini-2.5-pro',
      promptCache: true,
      metadata: { agentId: 'agent-gem' },
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      // drain
    }
    expect(seenBody.prompt_cache_key).toBeUndefined();
  });

  it('MagpiePluginHost invokes chat.headers with sessionID and filters non-effort variants in fetchModels', async () => {
    const dir = mkTempDir('rokbot-magpie-hooks-');
    const server: HostServer = createHostServer({
      dataDir: dir,
      port: 0,
      forceDemoLlm: false,
    });
    cleanups.push(() => server.stop());

    const pkgDir = path.join(dir, 'magpie-plugins', 'test-magpie-plugin');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, 'opencode.mjs'),
      `export async function TestPlugin() {
        return {
          async config(cfg) {
            cfg.provider['mock-mp'] = {
              name: 'Mock MP',
              npm: '@ai-sdk/openai-compatible',
              api: 'https://mock-mp.example.com/v1',
              models: { 'claude-sonnet-4-6': { name: 'Claude 4.6' } },
            };
          },
          auth: {
            provider: 'mock-mp',
            methods: [],
            async loader() {
              return { baseURL: 'https://mock-mp.example.com/v1', apiKey: 'mp-key', headers: { 'X-Base': '1' } };
            },
          },
          async 'chat.headers'(input, output) {
            output.headers['X-Plugin-Session'] = input.sessionID;
            output.headers['X-Plugin-Model'] = input.model.id;
          },
          provider: {
            async models() {
              return {
                'gpt-6.3-astra': {
                  name: 'GPT-6.3 Astra',
                  variants: { off: {}, fast: {}, '1m': {}, low: {}, high: {}, max: {}, ultra: {} },
                },
              };
            },
          },
        };
      }`,
    );

    server.db.setJsonScope('magpie_provider_plugins', {
      'test-magpie-plugin': {
        packageName: 'test-magpie-plugin',
        version: '1.0.0',
        dirName: 'test-magpie-plugin',
        entryFile: 'opencode.mjs',
        enabled: true,
        installedAtMs: Date.now(),
        updatedAtMs: Date.now(),
        providers: [
          {
            providerId: 'mock-mp',
            name: 'Mock MP',
            apiFormat: 'openai',
            baseUrl: 'https://mock-mp.example.com/v1',
            npm: '@ai-sdk/openai-compatible',
            staticModels: ['claude-sonnet-4-6'],
            hasLoader: true,
            hasUsage: false,
            hasModelsHook: true,
            methodCount: 0,
            iconKey: 'custom-oauth',
          },
        ],
      },
    });

    const rt = await server.magpiePlugins.createRuntimeFetch('mock-mp', 'acct-1', {
      sessionId: 'sess-xyz',
      modelId: 'gpt-6.3-astra',
      agentId: 'main',
    });
    expect(rt.headers['X-Base']).toBe('1');
    expect(rt.headers['X-Plugin-Session']).toBe('sess-xyz');
    expect(rt.headers['X-Plugin-Model']).toBe('gpt-6.3-astra');

    const models = await server.magpiePlugins.fetchModels('mock-mp', 'acct-1');
    const astra = models.find((m) => m.id === 'gpt-6.3-astra');
    expect(astra?.efforts).toEqual(['none', 'low', 'high', 'max', 'ultra']);
    expect(astra?.contextWindowTokens).toBe(1_000_000);
  });
});
