import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REBUILD_MAX_STALE_IMAGES } from '../src/kernel/engine/context-cache-tracker.js';
import { createOpenAiChatProvider } from '../src/kernel/providers/openai-chat.js';
import { createOpenAiResponsesProvider } from '../src/kernel/providers/openai-responses.js';
import type { StreamEvent } from '../src/kernel/providers/types.js';
import { normalizeVoiceSidecarMessages } from '../src/kernel/voice-tools.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

interface RecordedChatBody {
  model?: string;
  prompt_cache_key?: string;
  tools?: Array<{ type: string; function: { name: string; description: string; parameters: unknown } }>;
  messages: Array<{
    role: string;
    content: unknown;
    tool_calls?: unknown[];
    tool_call_id?: string;
  }>;
}

function startMockOpenAiChatServer(
  handler: (body: RecordedChatBody, callIndex: number) => {
    text?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  },
) {
  const bodies: RecordedChatBody[] = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(ch as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RecordedChatBody;
      const idx = bodies.length;
      bodies.push(body);
      const out = handler(body, idx);

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      if (out.text) {
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: out.text }, finish_reason: null }] })}\n\n`,
        );
      }
      if (out.toolCalls && out.toolCalls.length > 0) {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: out.toolCalls.map((tc, i) => ({
                    index: i,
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
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
        );
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
      }
      res.write(
        `data: ${JSON.stringify({
          choices: [],
          usage: {
            prompt_tokens: 20_000,
            completion_tokens: 10,
            prompt_tokens_details: { cached_tokens: 19_000 },
          },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise<{ url: string; bodies: RecordedChatBody[]; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        bodies,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function startMockResponsesServer() {
  const requests: Array<Record<string, unknown>> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const ch of req) chunks.push(ch as Buffer);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":0,"delta":"ok"}\n\n',
    );
    res.write(
      'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","model":"gpt-5","usage":{"input_tokens":10,"output_tokens":2}}}\n\n',
    );
    res.end();
  });
  return new Promise<{ url: string; requests: Array<Record<string, unknown>>; close: () => Promise<void> }>(
    (resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as { port: number };
        resolve({
          url: `http://127.0.0.1:${addr.port}/v1`,
          requests,
          close: () => new Promise<void>((r) => server.close(() => r())),
        });
      });
    },
  );
}

async function collectEvents(iter: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

describe('prompt cache stability', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function makeHostWithMockLlm(baseUrl?: string) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cache-stability-'));
    const server: HostServer = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: !baseUrl,
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    // Disable background Memory v2 auto-extraction/pre-compaction flush so mockLlm.bodies
    // strictly records the conversation, subagent, and warm-compaction LLM calls under test.
    server.db.saveMemoryConfig({
      enabled: false,
      preCompactionFlush: false,
      autoDreamEnabled: false,
    });
    if (baseUrl) {
      server.db.saveModelConfig({
        providers: [
          {
            id: 'mock-prov',
            name: 'Mock Provider',
            apiFormat: 'openai',
            baseUrl,
            apiKey: 'sk-test-123456',
          },
        ],
        profiles: [
          {
            id: 'mock-prof',
            name: 'Mock Profile',
            providerId: 'mock-prov',
            model: 'mock-model',
          },
        ],
        defaultRoute: { profileId: 'mock-prof' },
      });
      server.router.reloadFromDb();
    }
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    return { server, admin };
  }

  it('keeps PromptAssembler output byte-identical across seconds and unrelated bot updates', async () => {
    const { server, admin } = await makeHostWithMockLlm();
    const baseTime = Date.now() - 100_000;
    for (let i = 0; i < 24; i++) {
      server.db.insertAgent({
        id: `teammate-${String(i).padStart(2, '0')}`,
        ownerUserId: admin.id,
        name: `Teammate ${i}`,
        title: `Helper ${i}`,
        description: '',
        role: 'assistant',
        avatarPath: null,
        avatarVersion: 1,
        avatarShape: 'circle',
        avatarColor: 'blue',
        isActive: false,
        isRunning: false,
        isComposingMessage: false,
        hasUnread: false,
        unreadCount: 0,
        lastViewedAtMs: 0,
        lastActivityAtMs: 0,
        awaitingUserResponse: null,
        activeProgress: null,
        notificationsEnabled: true,
        notifyOnUpdatesEnabled: true,
        isHiddenFromSidebar: false,
        origin: 'user',
        isGroup: false,
        voice: {},
        createdAtMs: baseTime + i * 1000,
        updatedAtMs: baseTime + i * 1000,
      });
    }

    const main = server.db.getAgentRecord('main')!;
    const p1 = server.kernel.prompts.assemble({
      role: 'parent',
      speaker: main,
      conversation: main,
      userId: admin.id,
      isGroup: false,
    });
    expect(p1.prompt).toContain('Time zone:');
    expect(p1.prompt).toContain('Local date:');
    expect(p1.prompt).not.toContain('Local time:');

    // Touch an older teammate's updated_at_ms and wait > 1s.
    server.db.updateAgentFields('teammate-00', { updatedAtMs: Date.now() + 5000 });
    await new Promise((r) => setTimeout(r, 1100));

    const p2 = server.kernel.prompts.assemble({
      role: 'parent',
      speaker: main,
      conversation: main,
      userId: admin.id,
      isGroup: false,
    });
    expect(p2.prompt).toBe(p1.prompt);
  });

  it('uses a stepped window in getActiveTranscriptAfterSeq so start seq freezes across appends', async () => {
    const { server } = await makeHostWithMockLlm();
    const baseTs = Date.now() - 100_000;
    const appendMsg = (i: number) => {
      server.db.appendTranscriptEntry('main', {
        kind: 'message',
        id: `msg-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `content-${i}`,
        timestampMs: baseTs + i * 100,
      });
    };

    for (let i = 0; i < 210; i++) {
      appendMsg(i);
    }
    // Insert turn markers that must be excluded when excludeTurnMarkers is true.
    server.db.appendTranscriptEntry('main', {
      kind: 'turn-started',
      id: 'ts-marker-1',
      turnId: 't-1',
      requestId: 'r-1',
      timestampMs: baseTs + 30_000,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'turn-ended',
      id: 'te-marker-1',
      turnId: 't-1',
      requestId: 'r-1',
      status: 'completed',
      timestampMs: baseTs + 30_100,
    });

    const w1 = server.db.getActiveTranscriptAfterSeq('main', 0, 200, {
      windowStride: 64,
      excludeTurnMarkers: true,
    });
    expect(w1.length).toBeLessThanOrEqual(200);
    expect(w1.some((e) => e.kind === 'turn-started' || e.kind === 'turn-ended')).toBe(false);
    // total = 210 -> dropCount = ceil(10/64)*64 = 64 -> keepCount = 146 (starts at msg-64).
    expect(w1.length).toBe(146);
    expect(w1[0]!.id).toBe('msg-64');

    // Append 30 more messages (total = 240 -> still dropCount = 64 -> starts at msg-64).
    for (let i = 210; i < 240; i++) {
      appendMsg(i);
    }
    const w2 = server.db.getActiveTranscriptAfterSeq('main', 0, 200, {
      windowStride: 64,
      excludeTurnMarkers: true,
    });
    expect(w2.length).toBe(176);
    expect(w2[0]!.id).toBe('msg-64');

    // Append 25 more messages (total = 265 -> dropCount = ceil(65/64)*64 = 128 -> steps cleanly).
    for (let i = 240; i < 265; i++) {
      appendMsg(i);
    }
    const w3 = server.db.getActiveTranscriptAfterSeq('main', 0, 200, {
      windowStride: 64,
      excludeTurnMarkers: true,
    });
    expect(w3.length).toBe(137);
    expect(w3[0]!.id).toBe('msg-128');
  });

  it('keeps direct calls schema-stable and only expands the requested ToolSearch schema', async () => {
    const mock = await startMockOpenAiChatServer((_body, index) => {
      if (index === 0) return { toolCalls: [{ id: 'direct', name: 'ListPlugins', arguments: {} }] };
      if (index === 1) return { toolCalls: [{ id: 'discover', name: 'ToolSearch', arguments: { names: ['ListPlugins'] } }] };
      return { text: 'Finished.' };
    });
    cleanups.push(mock.close);
    const { server, admin } = await makeHostWithMockLlm(mock.url);
    server.db.appendTranscriptEntry('main', {
      kind: 'message', id: 'user-plugins', role: 'user', content: 'List plugins.', timestampMs: Date.now(),
    });
    server.kernel.runFollowUpTurn('main', admin.id, 'List plugins.');
    await server.kernel.drainAgent('main');

    expect(mock.bodies).toHaveLength(3);
    const [initial, direct, discovered] = mock.bodies;
    const names = (body: RecordedChatBody) => body.tools!.map((t) => t.function.name);
    expect(names(initial!)).toEqual(expect.arrayContaining(['DispatchWorkerTask', 'canvas_create', 'search_transcripts']));
    expect(names(initial!)).not.toContain('ListPlugins');
    expect(String(initial!.messages[0]!.content)).toContain('ListPlugins');
    expect(direct!.tools).toEqual(initial!.tools);
    expect(direct!.messages.find((m) => m.tool_call_id === 'direct')?.content).toContain('"ok":true');
    expect(names(discovered!).filter((name) => !names(initial!).includes(name))).toEqual(['ListPlugins']);
    expect(discovered!.tools!.filter((t) => t.function.name !== 'ListPlugins')).toEqual(initial!.tools);
    expect(discovered!.tools!.slice(0, -1)).toEqual(initial!.tools);
  });

  it('appends discoveries in call order, keeps the tail across turns, and never replays the catalog', async () => {
    const mock = await startMockOpenAiChatServer((_body, index) => {
      if (index === 0) return { toolCalls: [
        { id: 'team', name: 'ToolSearch', arguments: { names: ['TeamTasks', 'WebSearch'] } },
        { id: 'plugins', name: 'ToolSearch', arguments: { names: ['ListPlugins', 'TeamTasks'] } },
      ] };
      if (index === 1) return { toolCalls: [{ id: 'profile', name: 'ToolSearch', arguments: { query: 'UpdateProfile' } }] };
      return { text: 'Done.' };
    });
    cleanups.push(mock.close);
    const { server, admin } = await makeHostWithMockLlm(mock.url);
    for (const prompt of ['Load the tools.', 'What did you find?']) {
      server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt, clientNonce: prompt });
      await server.kernel.drainAgent('main');
    }
    expect(mock.bodies).toHaveLength(4);
    const [cold, batch, more, follow] = mock.bodies as [RecordedChatBody, RecordedChatBody, RecordedChatBody, RecordedChatBody];
    const names = (body: RecordedChatBody) => body.tools!.map(t => t.function.name);
    expect(names(cold)).toEqual(names(cold).sort());
    expect(names(batch)).toEqual([...names(cold), 'TeamTasks', 'ListPlugins']);
    expect(names(more)).toEqual([...names(batch), 'UpdateProfile']);
    expect(follow.tools).toEqual(more.tools);
    for (let i = 1; i < mock.bodies.length; i++) {
      const before = mock.bodies[i - 1]!;
      const after = mock.bodies[i]!;
      expect(after.tools!.slice(0, before.tools!.length)).toEqual(before.tools);
      expect(after.messages.slice(0, before.messages.length)).toEqual(before.messages);
    }
    expect(JSON.stringify(follow.messages.slice(1))).not.toContain('## Additional tools');
  });

  it('preserves exact byte-for-byte prefix across turns including 15 KB tool output, automation, and voice turns', async () => {
    const bigPayload = 'A'.repeat(15_000);
    const mockLlm = await startMockOpenAiChatServer((body, callIndex) => {
      if (callIndex === 0) {
        return {
          toolCalls: [
            {
              id: 'call_big_1',
              name: 'ReadNote',
              arguments: { path: 'big-fixture.md' },
            },
          ],
        };
      }
      if (body.messages.some((m) => m.role === 'tool' && m.tool_call_id === 'call_big_1') && callIndex === 1) {
        return { text: 'Turn 1 complete.' };
      }
      return { text: `Reply ${callIndex}` };
    });
    cleanups.push(mockLlm.close);

    const { server, admin } = await makeHostWithMockLlm(mockLlm.url);

    // Return a 15 KB tool payload (between legacy 8 KB and unified 32 KB limits) through a real built-in tool.
    vi.spyOn(server.kernel.tools, 'execute').mockImplementationOnce(async () => ({
      output: bigPayload,
      isError: false,
    }));

    // Turn 1: triggers 15 KB tool result then final response.
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'user-turn-1',
      role: 'user',
      content: 'Run big fixture',
      timestampMs: Date.now() - 2000,
    });
    server.kernel.runFollowUpTurn('main', admin.id, 'Run big fixture');
    await server.kernel.drainAgent('main');
    expect(mockLlm.bodies.length).toBe(2);
    const turn1Step2 = mockLlm.bodies[1]!;

    // Wait > 1s so a per-second timestamp would have broken the prefix.
    await new Promise((r) => setTimeout(r, 1100));

    // Turn 2: must share an exact byte-for-byte prefix with Turn 1 Step 2 (system + user + assistant tool call + 15 KB tool result).
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'user-turn-2',
      role: 'user',
      content: 'Follow up',
      timestampMs: Date.now(),
    });
    server.kernel.runFollowUpTurn('main', admin.id, 'Follow up');
    await server.kernel.drainAgent('main');
    expect(mockLlm.bodies.length).toBe(3);
    const turn2 = mockLlm.bodies[2]!;

    expect(turn2.messages[0]).toEqual(turn1Step2.messages[0]);
    for (let i = 0; i < turn1Step2.messages.length; i++) {
      expect(JSON.stringify(turn2.messages[i])).toBe(JSON.stringify(turn1Step2.messages[i]));
    }
    expect(String(turn2.messages[3]!.content)).toContain(bigPayload);
    expect(String(turn2.messages[1]!.content)).toContain('[Local time:');

    // Hidden automation turns separated by > 1s keep identical system prompt & automation prompt prefix.
    const autoPrompt = 'Check monitored feed and report changes only.';
    await server.kernel.runHiddenTurn('main', admin.id, autoPrompt, { role: 'automation' });
    await server.kernel.drainAgent('main');
    await new Promise((r) => setTimeout(r, 1100));
    await server.kernel.runHiddenTurn('main', admin.id, autoPrompt, { role: 'automation' });
    await server.kernel.drainAgent('main');

    const auto1 = mockLlm.bodies[3]!;
    const auto2 = mockLlm.bodies[4]!;
    expect(auto2.messages[0]).toEqual(auto1.messages[0]);
    const auto1Last = String(auto1.messages.at(-1)?.content ?? '');
    const auto2Last = String(auto2.messages.at(-1)?.content ?? '');
    expect(auto1Last.startsWith(autoPrompt)).toBe(true);
    expect(auto2Last.startsWith(autoPrompt)).toBe(true);
    expect(auto1Last).toContain('[Current local time:');
    expect(auto2Last).toContain('[Current local time:');
    expect(auto1Last).not.toBe(auto2Last);

    // Consecutive voice call turns separated by > 1s keep identical system prompt & history prefix.
    await server.kernel.streamVoiceTurn('main', admin.id, 'First spoken question', () => {});
    await new Promise((r) => setTimeout(r, 1100));
    await server.kernel.streamVoiceTurn('main', admin.id, 'Second spoken question', () => {});

    const voice1 = mockLlm.bodies[5]!;
    const voice2 = mockLlm.bodies[6]!;
    expect(voice2.messages[0]).toEqual(voice1.messages[0]);
    expect(voice1.messages.length).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < voice1.messages.length - 1; i++) {
      expect(JSON.stringify(voice2.messages[i])).toBe(JSON.stringify(voice1.messages[i]));
    }
    expect(String(voice1.messages.at(-1)?.content ?? '')).toContain('Current local time:');
    expect(String(voice2.messages.at(-1)?.content ?? '')).toContain('Current local time:');

    // Compaction / invalidation clears the cached prefix cleanly without throwing.
    const cacheMap = (server.kernel as unknown as { sentPrefixStates: Map<string, unknown> }).sentPrefixStates;
    expect(cacheMap.size).toBeGreaterThan(0);
    server.kernel.invalidateSentPrefixState('main');
    expect(cacheMap.size).toBe(0);
  });

  it('stabilizes OpenAI Responses prompt_cache_key using agent metadata when present', async () => {
    const mockResp = await startMockResponsesServer();
    cleanups.push(mockResp.close);

    const provider = createOpenAiResponsesProvider({
      id: 'p-resp',
      name: 'Mock Responses',
      apiFormat: 'openai-responses',
      baseUrl: mockResp.url,
      apiKey: 'sk-resp-test',
    });

    await collectEvents(
      provider.stream({
        model: 'gpt-5',
        promptCache: true,
        metadata: { agentId: 'conv-1', botId: 'bot-1' },
        messages: [
          { role: 'system', content: 'Stable system instructions' },
          { role: 'user', content: 'Old first user turn' },
        ],
      }),
    );
    await collectEvents(
      provider.stream({
        model: 'gpt-5',
        promptCache: true,
        metadata: { agentId: 'conv-1', botId: 'bot-1' },
        messages: [
          { role: 'system', content: 'Stable system instructions' },
          { role: 'user', content: 'Shifted first user turn after window stride' },
        ],
      }),
    );
    expect(mockResp.requests[0]!.prompt_cache_key).toBe(mockResp.requests[1]!.prompt_cache_key);

    // Without agentId metadata, falls back to hashing first user content.
    await collectEvents(
      provider.stream({
        model: 'gpt-5',
        promptCache: true,
        messages: [
          { role: 'system', content: 'Stable system instructions' },
          { role: 'user', content: 'Prompt A' },
        ],
      }),
    );
    await collectEvents(
      provider.stream({
        model: 'gpt-5',
        promptCache: true,
        messages: [
          { role: 'system', content: 'Stable system instructions' },
          { role: 'user', content: 'Prompt B' },
        ],
      }),
    );
    expect(mockResp.requests[2]!.prompt_cache_key).not.toBe(mockResp.requests[3]!.prompt_cache_key);
  });

  it('P0: canonicalizes and sorts tools in openai-chat & openai-responses, and raises REBUILD_MAX_STALE_IMAGES to 8', async () => {
    expect(REBUILD_MAX_STALE_IMAGES).toBe(8);

    const mockChat = await startMockOpenAiChatServer(() => ({ text: 'ok' }));
    cleanups.push(mockChat.close);

    const chatProv = createOpenAiChatProvider({
      id: 'p-chat',
      name: 'Mock Chat',
      apiFormat: 'openai',
      baseUrl: mockChat.url,
      apiKey: 'sk-test',
    });

    const toolsOrderA = [
      { name: 'z_tool', description: 'z', parameters: { b: 2, a: { y: 1, x: 2 } } },
      { name: 'a_tool', description: 'a', parameters: { d: 4, c: 3 } },
    ];
    const toolsOrderB = [
      { name: 'a_tool', description: 'a', parameters: { c: 3, d: 4 } },
      { name: 'z_tool', description: 'z', parameters: { a: { x: 2, y: 1 }, b: 2 } },
    ];

    await collectEvents(
      chatProv.stream({
        model: 'gpt-4o',
        promptCache: true,
        metadata: { agentId: 'bot-1' },
        tools: toolsOrderA,
        messages: [
          { role: 'system', content: 'Sys' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'c1', name: 'z_tool', arguments: { b: 2, a: 1 } }],
          },
          { role: 'tool', toolCallId: 'c1', name: 'z_tool', content: 'res' },
        ],
      }),
    );
    await collectEvents(
      chatProv.stream({
        model: 'gpt-4o',
        promptCache: true,
        metadata: { agentId: 'bot-1' },
        tools: toolsOrderB,
        messages: [
          { role: 'system', content: 'Sys' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'c1', name: 'z_tool', arguments: { a: 1, b: 2 } }],
          },
          { role: 'tool', toolCallId: 'c1', name: 'z_tool', content: 'res' },
        ],
      }),
    );

    expect(JSON.stringify(mockChat.bodies[0]!.tools)).toBe(JSON.stringify(mockChat.bodies[1]!.tools));
    expect(mockChat.bodies[0]!.tools!.map((t) => t.function.name)).toEqual(['a_tool', 'z_tool']);
    expect(JSON.stringify(mockChat.bodies[0]!.messages)).toBe(JSON.stringify(mockChat.bodies[1]!.messages));
    // Loopback URL (127.0.0.1) omits prompt_cache_key for compatibility with local servers.
    expect(mockChat.bodies[0]!.prompt_cache_key).toBeUndefined();

    // Verify openai-responses sorts tools, canonicalizes args, and sends prompt_cache_retention: '24h'.
    const mockResp = await startMockResponsesServer();
    cleanups.push(mockResp.close);
    const respProv = createOpenAiResponsesProvider({
      id: 'p-resp',
      name: 'Mock Resp',
      apiFormat: 'openai-responses',
      baseUrl: mockResp.url,
      apiKey: 'sk-test',
    });
    await collectEvents(
      respProv.stream({
        model: 'gpt-5',
        promptCache: true,
        metadata: { agentId: 'conv-1' },
        tools: toolsOrderA,
        messages: [
          { role: 'system', content: 'Sys' },
          { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'z_tool', arguments: { z: 1, a: 2 } }] },
          { role: 'tool', toolCallId: 'c1', name: 'z_tool', content: 'done' },
        ],
      }),
    );
    const req0 = mockResp.requests[0]!;
    expect(req0.prompt_cache_retention).toBe('24h');
    expect((req0.tools as Array<{ name: string }>).map((t) => t.name)).toEqual(['a_tool', 'z_tool']);
    const fc = (req0.input as Array<{ type: string; arguments?: string }>).find((i) => i.type === 'function_call');
    expect(fc?.arguments).toBe('{"a":2,"z":1}');
  });

  it('P1: uses stepped tail window in normalizeVoiceSidecarMessages for long calls', () => {
    const rawMessages = [
      { role: 'system' as const, content: 'Voice sys' },
      { role: 'user' as const, content: 'Start' },
    ];
    const mkTurns = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        speaker: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        text: `Turn ${i}`,
      }));
    const v17 = normalizeVoiceSidecarMessages({
      rawMessages,
      priorCallTurns: mkTurns(17),
      voicePrompt: 'Q17',
      maxCallTurns: 16,
    });
    const v20 = normalizeVoiceSidecarMessages({
      rawMessages,
      priorCallTurns: mkTurns(20),
      voicePrompt: 'Q20',
      maxCallTurns: 16,
    });
    // Both 17 and 20 should drop the exact same quantum (8), starting at Turn 8.
    expect(String(v17[1]!.content)).toContain('Turn 8');
    expect(String(v20[1]!.content)).toContain('Turn 8');
    expect(String(v17[1]!.content)).not.toContain('Turn 7');
  });

  it('P1 & P2: keeps frozen system baseline with hidden <system-reminder> deltas, warm compaction, forked subagent, and cache telemetry', async () => {
    let callIdx = 0;
    const mockLlm = await startMockOpenAiChatServer((body) => {
      const idx = callIdx++;
      const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
      if (typeof lastUser?.content === 'string' && lastUser.content.includes('Summarize the conversation')) {
        return { text: 'Warm compaction summary ok.' };
      }
      if (typeof lastUser?.content === 'string' && lastUser.content.includes('Forked subagent task')) {
        if (!body.messages.some((m) => m.role === 'tool' && m.tool_call_id === 'sub_fork_block')) {
          return {
            toolCalls: [{ id: 'sub_fork_block', name: 'Task', arguments: { prompt: 'nested' } }],
          };
        }
        return { text: 'Forked subtask finished cleanly.' };
      }
      return { text: `Reply ${idx}` };
    });
    cleanups.push(mockLlm.close);

    const { server, admin } = await makeHostWithMockLlm(mockLlm.url);
    // In dual-brain mode the frontdesk uses slim tools while forked subagents run with worker tools;
    // disable dualBrainFrontdesk here to verify single-brain forked tool-list inheritance parity.
    server.db.setHostSettings(admin.id, 'admin', { dualBrainFrontdesk: false });

    // Turn 1: establishes frozen system baseline.
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'u-p2-1',
      role: 'user',
      content: 'Hello baseline',
      timestampMs: Date.now() - 2000,
    });
    server.kernel.runFollowUpTurn('main', admin.id, 'Hello baseline');
    await server.kernel.drainAgent('main');
    const turn1 = mockLlm.bodies[0]!;
    const pinnedSys = String(turn1.messages[0]!.content);

    // Mutate memory + add task + add skill between turns.
    server.db.setAgentMemory('main', 'Remember codename: PhoenixCache');
    const edit = await server.kernel.tools.execute('main', admin.id, 'UpdateMemory', {
      scope: 'user', mode: 'replace', content: '- Prefer concise review summaries.',
    });
    expect(edit.isError).toBeFalsy();
    server.db.db
      .prepare(
        'INSERT INTO agent_tasks (id, agent_id, title, status, notes, done, read, pinned, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?, ?)',
      )
      .run('task-p2-1', 'main', 'Ship cache v2', 'in_progress', 'verify deltas', Date.now(), Date.now());
    server.db.db
      .prepare(
        'INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
      )
      .run('sk-p2-1', 'main', 'CacheAudit', 'Inspect hit rates', 'steps', admin.id, Date.now(), Date.now());

    // Turn 2: system prompt MUST stay 100% byte-identical; changes arrive as <system-reminder> runtime-context entry.
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'u-p2-2',
      role: 'user',
      content: 'What changed?',
      timestampMs: Date.now(),
    });
    server.kernel.runFollowUpTurn('main', admin.id, 'What changed?');
    await server.kernel.drainAgent('main');
    const turn2 = mockLlm.bodies[1]!;

    expect(String(turn2.messages[0]!.content)).toBe(pinnedSys);
    const deltaMsg = turn2.messages.find(
      (m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('<system-reminder>'),
    );
    expect(deltaMsg).toBeDefined();
    expect(String(deltaMsg!.content)).toContain('PhoenixCache');
    expect(String(deltaMsg!.content)).toContain('Prefer concise review summaries.');
    expect(String(deltaMsg!.content)).toContain('Ship cache v2');
    expect(String(deltaMsg!.content)).toContain('CacheAudit');

    // runtime-context entries must be hidden from UI transcript display queries.
    const uiWindow = server.db.getTranscriptWindowForDisplay('main', undefined, 50);
    expect(uiWindow.entries.some((e) => e.kind === 'runtime-context')).toBe(false);

    // Telemetry should report warm-append on Turn 2.
    const ctxSnap = server.kernel.inspectContext('main', false);
    expect(ctxSnap.promptCache.status).toBe('warm-append');

    // Forked subagent must inherit parent's exact system prompt, history prefix, and tool list, while blocking recursive Task.
    const forkRes = await server.kernel.runSubagent({
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId: admin.id,
      prompt: 'Analyze the cached state',
      subagentType: 'generalPurpose',
      maxSteps: 4,
      fork: true,
    });
    expect(forkRes.ok).toBe(true);
    expect(forkRes.result).toBe('Forked subtask finished cleanly.');
    const forkReq1 = mockLlm.bodies[2]!;
    const forkReq2 = mockLlm.bodies[3]!;
    expect(String(forkReq1.messages[0]!.content)).toBe(pinnedSys);
    expect(JSON.stringify(forkReq1.tools)).toBe(JSON.stringify(turn2.tools));
    const blockedToolMsg = forkReq2.messages.find(
      (m) => m.role === 'tool' && m.tool_call_id === 'sub_fork_block',
    );
    expect(String(blockedToolMsg?.content ?? '')).toContain('disabled inside forked subagents');

    // Warm compaction replays parent system prompt + tools + messages prefix and records kind='summary' usage.
    const bodiesBeforeCmp = mockLlm.bodies.length;
    const cmpRes = await server.kernel.compactContext('main', true);
    expect(cmpRes.ok).toBe(true);
    expect(cmpRes.message).toBe('Warm compaction summary ok.');
    const cmpReq = mockLlm.bodies[bodiesBeforeCmp]!;
    expect(String(cmpReq.messages[0]!.content)).toBe(pinnedSys);
    expect(JSON.stringify(cmpReq.tools)).toBe(JSON.stringify(turn2.tools));
    expect(String(cmpReq.messages.at(-1)?.content ?? '')).toContain('Summarize the conversation');

    const sumRow = server.db.db
      .prepare("SELECT count(*) c FROM usage_ledger WHERE agent_id = 'main' AND kind = 'summary'")
      .get() as { c: number };
    expect(sumRow.c).toBeGreaterThanOrEqual(1);

    // After compaction, prompt_baselines is cleared so the next turn consolidates a fresh system prompt containing PhoenixCache.
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'u-p2-3',
      role: 'user',
      content: 'Fresh after compact',
      timestampMs: Date.now() + 1000,
    });
    server.kernel.runFollowUpTurn('main', admin.id, 'Fresh after compact');
    await server.kernel.drainAgent('main');
    const afterCmpReq = mockLlm.bodies.at(-1)!;
    expect(String(afterCmpReq.messages[0]!.content)).toContain('PhoenixCache');
    expect(String(afterCmpReq.messages[0]!.content)).toContain('Prefer concise review summaries.');
  });

  it('sends Codex OAuth session-id / session_id / x-client-request-id / sticky x-codex-turn-state and isolates across credentials', async () => {
    const captured: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];
    let callNum = 0;

    const fakeFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const idx = callNum++;
      const hdrs: Record<string, string> = {};
      if (init?.headers && typeof init.headers === 'object') {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          hdrs[k.toLowerCase()] = v;
        }
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      captured.push({ headers: hdrs, body });
      expect(String(input)).toContain('/backend-api/codex/responses');

      if (idx === 2) {
        return new Response(JSON.stringify({ error: { message: 'bad turn state' } }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }

      const respHeaders: Record<string, string> = { 'content-type': 'text/event-stream' };
      if (idx === 0) respHeaders['x-codex-turn-state'] = 'turn-state-acct-a-1';
      return new Response(
        'event: response.completed\ndata: {"type":"response.completed","response":{"output":[],"usage":{"input_tokens":100,"output_tokens":5,"input_tokens_details":{"cached_tokens":95}}}}\n\n',
        { status: 200, headers: respHeaders },
      );
    };

    const provA = createOpenAiResponsesProvider(
      {
        id: 'prov-codex',
        name: 'ChatGPT OAuth',
        apiFormat: 'openai-responses',
        baseUrl: 'https://chatgpt.com/backend-api/codex',
        apiKey: 'tok-acct-a',
        authMode: 'oauth',
        // Simulate router buildOAuthHeaders() passing Accept: application/json for non-streaming calls.
        headers: { Accept: 'application/json', 'chatgpt-account-id': 'acct-a' },
      },
      fakeFetch as typeof fetch,
    );

    const reqBase = {
      model: 'gpt-6.3-astra',
      promptCache: true,
      metadata: { agentId: 'conv-codex-1', botId: 'bot-1' },
      messages: [
        { role: 'system' as const, content: 'Codex system prompt' },
        { role: 'user' as const, content: 'Turn 1' },
      ],
    };

    // Call 0: first turn -> no turn state yet, must send UUID session-id == session_id == prompt_cache_key and Accept: text/event-stream.
    await collectEvents(provA.stream(reqBase));
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const sid0 = captured[0]!.headers['session-id'];
    expect(sid0).toMatch(uuidRe);
    expect(captured[0]!.headers['session_id']).toBe(sid0);
    expect(captured[0]!.body.prompt_cache_key).toBe(sid0);
    expect(captured[0]!.headers['x-client-request-id']).toBeTruthy();
    expect(captured[0]!.headers['accept']).toBe('text/event-stream');
    expect(captured[0]!.headers['x-codex-turn-state']).toBeUndefined();

    // Call 1: fresh provider instance with SAME credentials -> must replay sticky x-codex-turn-state.
    const provA2 = createOpenAiResponsesProvider(
      {
        id: 'prov-codex',
        name: 'ChatGPT OAuth',
        apiFormat: 'openai-responses',
        baseUrl: 'https://chatgpt.com/backend-api/codex',
        apiKey: 'tok-acct-a',
        authMode: 'oauth',
        headers: { Accept: 'application/json', 'chatgpt-account-id': 'acct-a' },
      },
      fakeFetch as typeof fetch,
    );
    await collectEvents(provA2.stream({
      ...reqBase,
      messages: [
        { role: 'system', content: 'Codex system prompt' },
        { role: 'user', content: 'Turn 2 after reload' },
      ],
    }));
    expect(captured[1]!.headers['session-id']).toBe(sid0);
    expect(captured[1]!.headers['x-codex-turn-state']).toBe('turn-state-acct-a-1');
    expect(captured[1]!.headers['x-client-request-id']).not.toBe(captured[0]!.headers['x-client-request-id']);

    // Call 2: returns 500 -> clears cached turn state.
    await expect(collectEvents(provA2.stream(reqBase))).rejects.toThrow();

    // Call 3: after 500, turn state must have been cleared.
    await collectEvents(provA2.stream(reqBase));
    expect(captured[3]!.headers['x-codex-turn-state']).toBeUndefined();

    // Call 4: different credentials -> isolated cache namespace (must NOT leak acct-a turn state).
    await collectEvents(provA2.stream(reqBase)); // re-check clean
    const provB = createOpenAiResponsesProvider(
      {
        id: 'prov-codex',
        name: 'ChatGPT OAuth',
        apiFormat: 'openai-responses',
        baseUrl: 'https://chatgpt.com/backend-api/codex',
        apiKey: 'tok-acct-b',
        authMode: 'oauth',
        headers: { 'chatgpt-account-id': 'acct-b' },
      },
      fakeFetch as typeof fetch,
    );
    await collectEvents(provB.stream(reqBase));
    expect(captured.at(-1)!.headers['x-codex-turn-state']).toBeUndefined();
    expect(captured.at(-1)!.headers['session-id']).toBe(sid0);

    // Concurrent subagent metadata produces isolated session-id.
    await collectEvents(
      provA2.stream({
        ...reqBase,
        metadata: { agentId: 'conv-codex-1', botId: 'bot-1', subagentId: 'sub-99', subagentType: 'computerUse' },
      }),
    );
    const subReq = captured.at(-1)!;
    expect(subReq.headers['session-id']).not.toBe(sid0);
    expect(subReq.headers['x-openai-subagent']).toBe('computerUse');

    // Non-loopback standard Responses relay sends hyphenated session-id matching prompt_cache_key (no session_id underscore).
    const relayCaptured: Record<string, string>[] = [];
    const relayProv = createOpenAiResponsesProvider(
      {
        id: 'prov-relay',
        name: 'Relay',
        apiFormat: 'openai-responses',
        baseUrl: 'https://relay.example.com/v1',
        apiKey: 'sk-relay',
      },
      (async (_url, init) => {
        const hdrs: Record<string, string> = {};
        for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
          hdrs[k.toLowerCase()] = v;
        }
        relayCaptured.push(hdrs);
        return new Response(
          'event: response.completed\ndata: {"type":"response.completed","response":{"output":[],"usage":{"input_tokens":10,"output_tokens":2}}}\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }) as typeof fetch,
    );
    await collectEvents(relayProv.stream(reqBase));
    expect(relayCaptured[0]!['session-id']).toBeTruthy();
    expect(relayCaptured[0]!['session_id']).toBeUndefined();
  });
});
