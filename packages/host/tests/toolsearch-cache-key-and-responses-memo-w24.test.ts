import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_ALWAYS_ON_TOOLS,
  MANAGED_SHELL_CONTROL_TOOLS,
  partitionDeferredTools,
} from '../src/kernel/engine/deferred-tools.js';
import * as canonicalJson from '../src/kernel/providers/canonical-json.js';
import { createOpenAiChatProvider } from '../src/kernel/providers/openai-chat.js';
import { createOpenAiResponsesProvider } from '../src/kernel/providers/openai-responses.js';
import type { ChatMessage, StreamEvent, ToolSpec } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function tool(name: string, extra: Partial<ToolSpec> = {}): ToolSpec {
  return {
    name,
    description: extra.description ?? `${name} description.`,
    parameters: extra.parameters ?? { type: 'object', properties: {} },
    ...(extra.source ? { source: extra.source } : {}),
  };
}

async function drainEvents(iter: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

function makeChatSseResponse(opts?: {
  text?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}): Response {
  const chunks: string[] = [];
  if (opts?.toolCalls && opts.toolCalls.length > 0) {
    chunks.push(
      `data: ${JSON.stringify({
        choices: [
          {
            index: 0,
            delta: {
              role: 'assistant',
              tool_calls: opts.toolCalls.map((tc, idx) => ({
                index: idx,
                id: tc.id,
                type: 'function',
                function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
              })),
            },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
    chunks.push(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
    );
  } else {
    chunks.push(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: { content: opts?.text ?? 'ok' }, finish_reason: 'stop' }],
      })}\n\n`,
    );
  }
  chunks.push('data: [DONE]\n\n');
  return new Response(chunks.join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function makeResponsesSseResponse(opts?: {
  text?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}): Response {
  const chunks: string[] = [];
  if (opts?.toolCalls && opts.toolCalls.length > 0) {
    for (let i = 0; i < opts.toolCalls.length; i++) {
      const tc = opts.toolCalls[i]!;
      const itemId = `fc_${i}`;
      chunks.push(
        `event: response.output_item.added\ndata: ${JSON.stringify({
          type: 'response.output_item.added',
          output_index: i,
          item: { id: itemId, type: 'function_call', call_id: tc.id, name: tc.name, arguments: '' },
        })}\n\n`,
      );
      chunks.push(
        `event: response.function_call_arguments.done\ndata: ${JSON.stringify({
          type: 'response.function_call_arguments.done',
          output_index: i,
          item_id: itemId,
          arguments: JSON.stringify(tc.arguments),
        })}\n\n`,
      );
    }
    chunks.push(
      `event: response.completed\ndata: ${JSON.stringify({
        type: 'response.completed',
        response: { status: 'completed', model: 'gpt-5', usage: { input_tokens: 20, output_tokens: 5 } },
      })}\n\n`,
    );
  } else {
    chunks.push(
      `event: response.output_text.delta\ndata: ${JSON.stringify({
        type: 'response.output_text.delta',
        output_index: 0,
        delta: opts?.text ?? 'ok',
      })}\n\n`,
    );
    chunks.push(
      `event: response.completed\ndata: ${JSON.stringify({
        type: 'response.completed',
        response: { status: 'completed', model: 'gpt-5', usage: { input_tokens: 20, output_tokens: 2 } },
      })}\n\n`,
    );
  }
  return new Response(chunks.join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

describe('Wave 24D: ToolSearch cache-key stability and OpenAI Responses memoization', () => {
  it('exposes stable baseToolCount from partitionDeferredTools across ToolSearch activations and sticky controls', () => {
    const catalog = canonicalJson.snapshotToolCatalog([
      ...Array.from(CORE_ALWAYS_ON_TOOLS, (name) => tool(name)),
      ...Array.from(MANAGED_SHELL_CONTROL_TOOLS, (name) => tool(name)),
      tool('box_exec'),
      tool('ToolSearch'),
      tool('ManagePlan'),
      tool('ListPlugins'),
      tool('HostSystemInfo'),
    ]);

    const cold = partitionDeferredTools(catalog, new Set(), {
      enabled: true,
      threshold: 10,
      managedShell: true,
      isGroup: false,
    });
    expect(cold.baseToolCount).toBe(cold.activeTools.length);
    for (const ctrl of MANAGED_SHELL_CONTROL_TOOLS) {
      expect(cold.activeTools.map((t) => t.name)).toContain(ctrl);
    }

    const warm = partitionDeferredTools(catalog, new Set(['ListPlugins', 'ManagePlan']), {
      enabled: true,
      threshold: 10,
      managedShell: true,
      isGroup: false,
    });
    expect(warm.baseToolCount).toBe(cold.baseToolCount);
    expect(warm.activeTools.slice(0, warm.baseToolCount)).toEqual(cold.activeTools);
    expect(warm.activeTools.slice(warm.baseToolCount).map((t) => t.name)).toEqual([
      'ListPlugins',
      'ManagePlan',
    ]);

    const disabled = partitionDeferredTools(catalog, new Set(['ListPlugins']), { enabled: false });
    expect(disabled.baseToolCount).toBe(disabled.activeTools.length);
  });

  it('keeps prompt_cache_key and session-id identical in openai-chat and openai-responses when ToolSearch appends tools mid-turn', async () => {
    const catalog = canonicalJson.snapshotToolCatalog([
      ...Array.from(CORE_ALWAYS_ON_TOOLS, (name) => tool(name)),
      tool('ToolSearch'),
      tool('ListPlugins', {
        parameters: { type: 'object', properties: { filter: { type: 'string' } } },
      }),
      tool('ManagePlan', {
        parameters: { type: 'object', properties: { goal: { type: 'string' } } },
      }),
    ]);

    const cold = partitionDeferredTools(catalog, new Set(), { enabled: true, threshold: 5 });
    const warm = partitionDeferredTools(catalog, new Set(['ListPlugins', 'ManagePlan']), {
      enabled: true,
      threshold: 5,
    });
    expect(warm.baseToolCount).toBe(cold.baseToolCount);
    expect(warm.activeTools.length).toBe(cold.activeTools.length + 2);

    const staticSys = 'S'.repeat(600);
    const messages: ChatMessage[] = [
      { role: 'system', content: staticSys },
      { role: 'user', content: 'run tool search' },
    ];
    const metadata = { tenantKey: 'tenant-w24', agentId: 'bot-w24' };

    for (const apiFormat of ['openai', 'openai-responses'] as const) {
      const captured: Array<{ body: Record<string, unknown>; headers: Record<string, string> }> = [];
      const fetchImpl = async (_url: unknown, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        captured.push({ body, headers });
        return apiFormat === 'openai' ? makeChatSseResponse() : makeResponsesSseResponse();
      };
      const provider =
        apiFormat === 'openai'
          ? createOpenAiChatProvider(
              {
                id: 'p-chat',
                name: 'Chat',
                apiFormat: 'openai',
                baseUrl: 'https://relay.example.com/v1',
                apiKey: 'sk-test',
              },
              fetchImpl as typeof fetch,
            )
          : createOpenAiResponsesProvider(
              {
                id: 'p-resp',
                name: 'Resp',
                apiFormat: 'openai-responses',
                baseUrl: 'https://relay.example.com/v1',
                apiKey: 'sk-test',
              },
              fetchImpl as typeof fetch,
            );

      await drainEvents(
        provider.stream({
          model: 'gpt-5',
          messages,
          tools: cold.activeTools,
          toolOrder: 'session',
          baseToolCount: cold.baseToolCount,
          promptCache: true,
          metadata,
        }),
      );
      await drainEvents(
        provider.stream({
          model: 'gpt-5',
          messages,
          tools: warm.activeTools,
          toolOrder: 'session',
          baseToolCount: warm.baseToolCount,
          promptCache: true,
          metadata,
        }),
      );

      expect(captured).toHaveLength(2);
      const req0 = captured[0]!;
      const req1 = captured[1]!;
      expect(typeof req0.body.prompt_cache_key).toBe('string');
      expect(req1.body.prompt_cache_key).toBe(req0.body.prompt_cache_key);
      expect(req1.headers['session-id']).toBe(req0.headers['session-id']);

      const tools0 = req0.body.tools as Array<Record<string, unknown>>;
      const tools1 = req1.body.tools as Array<Record<string, unknown>>;
      expect(tools1).toHaveLength(tools0.length + 2);
      expect(tools1.slice(0, tools0.length)).toEqual(tools0);
      const tailNames = tools1.slice(tools0.length).map((t) =>
        apiFormat === 'openai' ? (t.function as { name: string }).name : (t.name as string),
      );
      expect(tailNames).toEqual(['ListPlugins', 'ManagePlan']);
    }
  });

  it('threads baseToolCount end-to-end through Host turn execution when ToolSearch activates tools mid-turn', async () => {
    for (const apiFormat of ['openai', 'openai-responses'] as const) {
      const captured: Array<{ body: Record<string, unknown>; headers: Record<string, string> }> = [];
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `rokbot-w24-${apiFormat}-`));
      const server: HostServer = createHostServer({
        dataDir,
        port: 0,
        forceDemoLlm: false,
        fetchImpl: (async (_url: unknown, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          const headers = (init?.headers ?? {}) as Record<string, string>;
          const idx = captured.length;
          captured.push({ body, headers });
          if (idx === 0) {
            return apiFormat === 'openai'
              ? makeChatSseResponse({
                  toolCalls: [{ id: 'tc-search', name: 'ToolSearch', arguments: { names: ['ListPlugins'] } }],
                })
              : makeResponsesSseResponse({
                  toolCalls: [{ id: 'tc-search', name: 'ToolSearch', arguments: { names: ['ListPlugins'] } }],
                });
          }
          return apiFormat === 'openai'
            ? makeChatSseResponse({ text: 'Plugins ready.' })
            : makeResponsesSseResponse({ text: 'Plugins ready.' });
        }) as typeof fetch,
      });
      cleanups.push(async () => {
        await server.stop();
        fs.rmSync(dataDir, { recursive: true, force: true });
      });

      const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
      server.db.saveMemoryConfig({ enabled: false, preCompactionFlush: false, autoDreamEnabled: false });
      server.db.saveModelConfig(
        {
          version: 1,
          providers: [
            {
              id: 'p-relay',
              name: 'Relay',
              apiFormat,
              baseUrl: 'https://relay.example.com/v1',
              apiKey: 'sk-test-123',
            },
          ],
          profiles: [{ id: 'prof-1', name: 'Prof', providerId: 'p-relay', model: 'gpt-5' }],
          defaultRoute: { profileId: 'prof-1', effort: 'default', fallbacks: [] },
          botRoutes: {},
          botVoiceRoutes: {},
          scenarioRoutes: {},
        },
        'ok',
        null,
      );
      server.router.reloadFromDb();

      server.kernel.sendPrompt({
        agentId: 'main',
        userId: admin.id,
        prompt: 'Check plugins.',
        clientNonce: 'w24-e2e',
      });
      await server.kernel.drainAgent('main');

      const toolSteps = captured.filter((c) => Array.isArray(c.body.tools) && c.body.tools.length > 0);
      expect(toolSteps).toHaveLength(2);
      const [step0, step1] = toolSteps as [
        { body: Record<string, unknown>; headers: Record<string, string> },
        { body: Record<string, unknown>; headers: Record<string, string> },
      ];
      expect(typeof step0.body.prompt_cache_key).toBe('string');
      expect(step1.body.prompt_cache_key).toBe(step0.body.prompt_cache_key);
      expect(step1.headers['session-id']).toBe(step0.headers['session-id']);

      const wire0 = step0.body.tools as Array<Record<string, unknown>>;
      const wire1 = step1.body.tools as Array<Record<string, unknown>>;
      const getName = (t: Record<string, unknown>) =>
        apiFormat === 'openai' ? (t.function as { name: string }).name : (t.name as string);
      expect(wire0.map(getName)).not.toContain('ListPlugins');
      expect(wire1.length).toBe(wire0.length + 1);
      expect(wire1.slice(0, wire0.length)).toEqual(wire0);
      expect(getName(wire1.at(-1)!)).toBe('ListPlugins');
    }
  });

  it('invalidates prompt_cache_key on non-session mutable schema edits and .push() in both openai-chat and openai-responses', async () => {
    const staticSys = 'S'.repeat(600);
    const msgs: ChatMessage[] = [
      { role: 'system', content: staticSys },
      { role: 'user', content: 'hello' },
    ];
    const metadata = { tenantKey: 'tenant-mut', agentId: 'bot-mut' };

    for (const apiFormat of ['openai', 'openai-responses'] as const) {
      const payloads: Record<string, unknown>[] = [];
      const fetchImpl = async (_url: unknown, init?: RequestInit) => {
        payloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return apiFormat === 'openai' ? makeChatSseResponse() : makeResponsesSseResponse();
      };
      const provider =
        apiFormat === 'openai'
          ? createOpenAiChatProvider(
              {
                id: 'p-chat',
                name: 'Chat',
                apiFormat: 'openai',
                baseUrl: 'https://relay.example.com/v1',
                apiKey: 'sk-test',
              },
              fetchImpl as typeof fetch,
            )
          : createOpenAiResponsesProvider(
              {
                id: 'p-resp',
                name: 'Resp',
                apiFormat: 'openai-responses',
                baseUrl: 'https://relay.example.com/v1',
                apiKey: 'sk-test',
              },
              fetchImpl as typeof fetch,
            );

      const mutableTools: ToolSpec[] = [
        {
          name: 'beta',
          description: 'Beta v1',
          parameters: { type: 'object', properties: { x: { type: 'string' } } },
        },
      ];

      await drainEvents(
        provider.stream({ model: 'gpt-5', messages: msgs, tools: mutableTools, promptCache: true, metadata }),
      );
      const key0 = payloads[0]!.prompt_cache_key;
      expect(typeof key0).toBe('string');

      (mutableTools[0]!.parameters.properties as Record<string, { type: string }>).x!.type = 'number';
      await drainEvents(
        provider.stream({ model: 'gpt-5', messages: msgs, tools: mutableTools, promptCache: true, metadata }),
      );
      const key1 = payloads[1]!.prompt_cache_key;
      expect(key1).not.toBe(key0);
      const wireTools1 = payloads[1]!.tools as Array<Record<string, unknown>>;
      const params1 =
        apiFormat === 'openai'
          ? (wireTools1[0]!.function as { parameters: { properties: { x: { type: string } } } }).parameters
          : (wireTools1[0]!.parameters as { properties: { x: { type: string } } });
      expect(params1.properties.x.type).toBe('number');

      mutableTools.push({
        name: 'gamma',
        description: 'Gamma',
        parameters: { type: 'object', properties: {} },
      });
      await drainEvents(
        provider.stream({ model: 'gpt-5', messages: msgs, tools: mutableTools, promptCache: true, metadata }),
      );
      expect((payloads[2]!.tools as unknown[]).length).toBe(2);
      expect(payloads[2]!.prompt_cache_key).not.toBe(key1);

      // Same array reference with distinct baseToolCount vs omitted baseToolCount under session order must not collide
      await drainEvents(
        provider.stream({
          model: 'gpt-5',
          messages: msgs,
          tools: mutableTools,
          toolOrder: 'session',
          baseToolCount: 1,
          promptCache: true,
          metadata,
        }),
      );
      const keyBase1 = payloads[3]!.prompt_cache_key;
      await drainEvents(
        provider.stream({
          model: 'gpt-5',
          messages: msgs,
          tools: mutableTools,
          toolOrder: 'session',
          baseToolCount: 2,
          promptCache: true,
          metadata,
        }),
      );
      expect(payloads[4]!.prompt_cache_key).not.toBe(keyBase1);
      expect(payloads[4]!.prompt_cache_key).toBe(payloads[2]!.prompt_cache_key);
    }
  });

  it('memoizes toolBundleCache and cohortKeyCache in openai-responses across repeated frozen catalog steps', async () => {
    const payloads: Record<string, unknown>[] = [];
    const provider = createOpenAiResponsesProvider(
      {
        id: 'p-resp',
        name: 'Resp',
        apiFormat: 'openai-responses',
        baseUrl: 'https://relay.example.com/v1',
        apiKey: 'sk-test',
      },
      (async (_url: unknown, init?: RequestInit) => {
        payloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return makeResponsesSseResponse();
      }) as typeof fetch,
    );

    const sortSpy = vi.spyOn(canonicalJson, 'sortToolsDeterministically');
    const cohortSpy = vi.spyOn(canonicalJson, 'computeCohortPromptCacheKey');

    const staticSys = 'Z'.repeat(600);
    const frozenCatalog = Object.freeze(
      canonicalJson.snapshotToolCatalog([
        {
          name: 'alpha_unique_memo_test',
          description: 'Alpha memo',
          parameters: { type: 'object', properties: { b: { type: 'string' }, a: { type: 'number' } } },
        },
        {
          name: 'beta_unique_memo_test',
          description: 'Beta memo',
          parameters: { type: 'object', properties: { c: { type: 'boolean' } } },
        },
      ]),
    );
    const metadata = { tenantKey: 'tenant-memo-w24', agentId: 'bot-memo-w24' };

    // Step 0 (promptCache: false): sorts & maps tools once, omits toolsDigest lazily
    await drainEvents(
      provider.stream({
        model: 'gpt-5',
        messages: [
          { role: 'system', content: staticSys },
          { role: 'user', content: 'step 0' },
        ],
        tools: frozenCatalog,
        toolOrder: 'session',
        baseToolCount: 2,
        promptCache: false,
        metadata,
      }),
    );
    expect(sortSpy).toHaveBeenCalledTimes(1);
    expect(cohortSpy).not.toHaveBeenCalled();

    // Step 1 (promptCache: true): hits toolBundleCache for mappedTools, computes toolsDigest + cohortKey once
    await drainEvents(
      provider.stream({
        model: 'gpt-5',
        messages: [
          { role: 'system', content: staticSys },
          { role: 'user', content: 'step 1' },
        ],
        tools: frozenCatalog,
        toolOrder: 'session',
        baseToolCount: 2,
        promptCache: true,
        metadata,
      }),
    );
    expect(sortSpy).toHaveBeenCalledTimes(1);
    expect(cohortSpy).toHaveBeenCalledTimes(1);
    const key1 = payloads[1]!.prompt_cache_key;
    expect(typeof key1).toBe('string');

    // Step 2 (promptCache: true, repeated frozen catalog + staticSys): hits both toolBundleCache and cohortKeyCache
    await drainEvents(
      provider.stream({
        model: 'gpt-5',
        messages: [
          { role: 'system', content: staticSys },
          { role: 'user', content: 'step 1' },
          { role: 'assistant', content: 'ok' },
          { role: 'user', content: 'step 2' },
        ],
        tools: frozenCatalog,
        toolOrder: 'session',
        baseToolCount: 2,
        promptCache: true,
        metadata,
      }),
    );
    expect(sortSpy).toHaveBeenCalledTimes(1);
    expect(cohortSpy).toHaveBeenCalledTimes(1);
    expect(payloads[2]!.prompt_cache_key).toBe(key1);
  });
});
