import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REBUILD_MAX_STALE_IMAGES } from '../src/kernel/engine/context-cache-tracker.js';
import { PrefixContinuityTracker } from '../benchmarks/mock-llm-server.js';
import { createAnthropicProvider } from '../src/kernel/providers/anthropic.js';
import { computeCodexSessionId, computeCohortPromptCacheKey } from '../src/kernel/providers/canonical-json.js';
import { createOpenAiChatProvider } from '../src/kernel/providers/openai-chat.js';
import { createOpenAiResponsesProvider } from '../src/kernel/providers/openai-responses.js';
import type { StreamEvent } from '../src/kernel/providers/types.js';
import { planContext, turnReminder } from '../src/kernel/context-planner.js';
import { TOOL_SCREENSHOT_OBSERVATION_PREFIX } from '../src/kernel/engine/image-context.js';
import { normalizeVoiceSidecarMessages } from '../src/kernel/voice-tools.js';
import { truncateWorkerMessagesForPersistence } from '../src/kernel/worker/lifecycle.js';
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
    reasoning?: string;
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
      if (out.reasoning) {
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: out.reasoning }, finish_reason: null }] })}\n\n`,
        );
      }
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
    const firstUserIdx = turn2.messages.findIndex((m) => m.role === 'user');
    expect(firstUserIdx).toBeGreaterThanOrEqual(1);
    expect(String(turn2.messages[firstUserIdx]!.content)).toContain('[Local time:');
    expect(String(turn2.messages[firstUserIdx + 2]!.content)).toContain(bigPayload);
    // Volatile per-task sections move into the leading <system-reminder> inside messages[1] (role: 'user'), keeping messages[0] pure and tools cache intact.
    expect(turn2.messages[1]!.role).toBe('user');
    expect(String(turn2.messages[1]!.content)).toContain('<system-reminder>');
    expect(String(turn2.messages[0]!.content)).not.toContain('Local date:');
    expect(String(turn2.messages[0]!.content)).not.toContain('Mode: Direct Message');

    // Hidden automation turns separated by > 1s keep identical system prompt & automation prompt prefix.
    const autoPrompt = 'Check monitored feed and report changes only.';
    await server.kernel.runHiddenTurn('main', admin.id, autoPrompt, { role: 'automation' });
    await server.kernel.drainAgent('main');
    await new Promise((r) => setTimeout(r, 1100));
    await server.kernel.runHiddenTurn('main', admin.id, autoPrompt, { role: 'automation' });
    await server.kernel.drainAgent('main');

    const auto1 = mockLlm.bodies[3]!;
    const auto2 = mockLlm.bodies[4]!;
    expect(auto1.messages[0]).toEqual(turn2.messages[0]);
    expect(auto1.messages.slice(0, turn2.messages.length)).toEqual(turn2.messages);
    expect(auto1.tools).toEqual(turn2.tools);
    expect(auto2.messages[0]).toEqual(auto1.messages[0]);
    const auto1Last = String(auto1.messages.at(-1)?.content ?? '');
    const auto2Last = String(auto2.messages.at(-1)?.content ?? '');
    expect(auto1Last.startsWith(autoPrompt)).toBe(true);
    expect(auto2Last.startsWith(autoPrompt)).toBe(true);
    expect(auto1Last).toContain('<system-reminder>');
    expect(auto1Last).toContain('Automation execution contract');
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

    // Interactive turn after hidden cron turns reuses turn2's exact prefix with zero rebuild and zero cron prompt leak.
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'user-turn-after-cron',
      role: 'user',
      content: 'Back to interactive chat',
      timestampMs: Date.now(),
    });
    server.kernel.runFollowUpTurn('main', admin.id, 'Back to interactive chat');
    await server.kernel.drainAgent('main');
    const afterCron = mockLlm.bodies[7]!;
    expect(server.kernel.inspectContext('main').promptCache?.rebuildReason).toBe('none');
    expect(afterCron.messages.slice(0, turn2.messages.length)).toEqual(turn2.messages);
    expect(JSON.stringify(afterCron.messages)).not.toContain(autoPrompt);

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
    const deltaMsg = turn2.messages
      .slice(2)
      .find((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('<system-reminder>'));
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
    expect(captured[0]!.body.instructions).toBe('');
    expect(captured[0]!.body.input).toEqual([
      { type: 'message', role: 'developer', content: 'Codex system prompt' },
      { type: 'message', role: 'user', content: 'Turn 1' },
    ]);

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

  it('uses default developer message for Codex OAuth without system prompt and leaves API-key routes on top-level instructions', async () => {
    const captured: Array<Record<string, unknown>> = [];
    const fakeFetch = (async (_url: string | URL, init?: RequestInit) => {
      captured.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(
        'event: response.completed\ndata: {"type":"response.completed","response":{"output":[],"usage":{"input_tokens":10,"output_tokens":2}}}\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof fetch;

    const codexProv = createOpenAiResponsesProvider(
      {
        id: 'prov-codex-empty-sys',
        name: 'ChatGPT OAuth',
        apiFormat: 'openai-responses',
        baseUrl: 'https://chatgpt.com/backend-api/codex',
        apiKey: 'tok-acct-empty',
        authMode: 'oauth',
        headers: { 'chatgpt-account-id': 'acct-empty' },
      },
      fakeFetch,
    );
    await collectEvents(
      codexProv.stream({
        model: 'gpt-6.3-astra',
        promptCache: true,
        metadata: { agentId: 'conv-codex-empty', botId: 'bot-1' },
        messages: [{ role: 'user', content: 'Hello without system prompt' }],
      }),
    );
    expect(captured[0]!.instructions).toBe('');
    expect(captured[0]!.input).toEqual([
      { type: 'message', role: 'developer', content: 'You are a helpful AI assistant.' },
      { type: 'message', role: 'user', content: 'Hello without system prompt' },
    ]);

    const apiKeyProv = createOpenAiResponsesProvider(
      {
        id: 'prov-openai-apikey',
        name: 'OpenAI API Key',
        apiFormat: 'openai-responses',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-standard',
      },
      fakeFetch,
    );
    await collectEvents(
      apiKeyProv.stream({
        model: 'gpt-4.1',
        promptCache: true,
        metadata: { agentId: 'conv-std-1', botId: 'bot-1' },
        messages: [
          { role: 'system', content: 'Standard system prompt' },
          { role: 'user', content: 'Hello standard' },
        ],
      }),
    );
    expect(captured[1]!.instructions).toBe('Standard system prompt');
    expect(captured[1]!.input).toEqual([
      { type: 'message', role: 'user', content: 'Hello standard' },
    ]);
  });

  it('handles Codex OAuth developer-message edge cases (whitespace, multi-system, retries, cache key, fork, mock-llm-server parity)', async () => {
    const captured: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];
    let failFirstWithBadParam = false;

    const fakeFetch = (async (_url: string | URL, init?: RequestInit) => {
      const hdrs: Record<string, string> = {};
      for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
        hdrs[k.toLowerCase()] = v;
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      captured.push({ headers: hdrs, body });
      if (failFirstWithBadParam) {
        failFirstWithBadParam = false;
        return new Response(
          JSON.stringify({ error: { message: 'Unknown parameter: prompt_cache_key', param: 'prompt_cache_key' } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        'event: response.completed\ndata: {"type":"response.completed","response":{"output":[],"usage":{"input_tokens":100,"output_tokens":5,"input_tokens_details":{"cached_tokens":95}}}}\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof fetch;

    const codexProv = createOpenAiResponsesProvider(
      {
        id: 'prov-codex-edge',
        name: 'ChatGPT OAuth',
        apiFormat: 'openai-responses',
        baseUrl: 'https://chatgpt.com/backend-api/codex',
        apiKey: 'tok-edge',
        authMode: 'oauth',
        headers: { 'chatgpt-account-id': 'acct-edge' },
      },
      fakeFetch,
    );

    // 1. Whitespace-only system prompt falls back to default developer message.
    await collectEvents(
      codexProv.stream({
        model: 'gpt-6.3-astra',
        promptCache: true,
        metadata: { agentId: 'conv-ws', botId: 'bot-1' },
        messages: [
          { role: 'system', content: '   \n\t  ' },
          { role: 'user', content: 'Hi' },
        ],
      }),
    );
    expect(captured[0]!.body.instructions).toBe('');
    expect(captured[0]!.body.input).toEqual([
      { type: 'message', role: 'developer', content: 'You are a helpful AI assistant.' },
      { type: 'message', role: 'user', content: 'Hi' },
    ]);

    // 2. Empty system prompt also falls back cleanly.
    await collectEvents(
      codexProv.stream({
        model: 'gpt-6.3-astra',
        promptCache: true,
        metadata: { agentId: 'conv-empty-str', botId: 'bot-1' },
        messages: [
          { role: 'system', content: '' },
          { role: 'user', content: 'Hi' },
        ],
      }),
    );
    expect(captured[1]!.body.instructions).toBe('');
    expect(captured[1]!.body.input).toEqual([
      { type: 'message', role: 'developer', content: 'You are a helpful AI assistant.' },
      { type: 'message', role: 'user', content: 'Hi' },
    ]);

    // 3. Multiple system messages (including mid-conversation) merge into one leading developer message.
    const multiSysIdx = captured.length;
    await collectEvents(
      codexProv.stream({
        model: 'gpt-6.3-astra',
        promptCache: true,
        messages: [
          { role: 'system', content: 'Sys A' },
          { role: 'user', content: 'First user' },
          { role: 'assistant', content: 'Ack' },
          { role: 'system', content: 'Sys B' },
          { role: 'user', content: 'Second user' },
        ],
      }),
    );
    const multiBody = captured[multiSysIdx]!.body;
    expect(multiBody.instructions).toBe('');
    expect(multiBody.input).toEqual([
      { type: 'message', role: 'developer', content: 'Sys A\n\nSys B' },
      { type: 'message', role: 'user', content: 'First user' },
      { type: 'message', role: 'assistant', content: 'Ack' },
      { type: 'message', role: 'user', content: 'Second user' },
    ]);
    // Without metadata.agentId, firstUser must skip the leading developer message and hash raw merged instructions.
    expect(multiBody.prompt_cache_key).toBe(
      computeCodexSessionId('gpt-6.3-astra', 'Sys A\n\nSys B', 'First user'),
    );

    // 4. Pre-stream retry inside buildPayload() must NOT duplicate the leading developer message.
    const retryStart = captured.length;
    failFirstWithBadParam = true;
    await collectEvents(
      codexProv.stream({
        model: 'gpt-6.3-astra',
        promptCache: true,
        metadata: { agentId: 'conv-retry', botId: 'bot-1' },
        messages: [
          { role: 'system', content: 'Retry sys' },
          { role: 'user', content: 'Retry user' },
        ],
      }),
    );
    expect(captured.length).toBe(retryStart + 2);
    for (const attempt of [captured[retryStart]!, captured[retryStart + 1]!]) {
      expect(attempt.body.instructions).toBe('');
      const inp = attempt.body.input as Array<Record<string, unknown>>;
      expect(inp.filter((item) => item.role === 'developer')).toHaveLength(1);
      expect(inp[0]).toEqual({ type: 'message', role: 'developer', content: 'Retry sys' });
    }
    expect(captured[retryStart + 1]!.body.prompt_cache_key).toBeUndefined();

    // 5. Forked subagent with forkShareParentCache shares parent cache key & leading developer message.
    const parentStart = captured.length;
    const dmSystem = 'Mode: Direct Message with Tester (`bot-1`)\nYou are a helpful assistant.';
    await collectEvents(
      codexProv.stream({
        model: 'gpt-6.3-astra',
        promptCache: true,
        metadata: { agentId: 'conv-fork', botId: 'bot-1' },
        messages: [
          { role: 'system', content: dmSystem },
          { role: 'user', content: 'Parent turn 1' },
        ],
      }),
    );
    await collectEvents(
      codexProv.stream({
        model: 'gpt-6.3-astra',
        promptCache: true,
        metadata: {
          agentId: 'conv-fork',
          botId: 'bot-1',
          subagentId: 'sub-fork-1',
          subagentType: 'generalPurpose',
          forkShareParentCache: true,
        },
        messages: [
          { role: 'system', content: dmSystem },
          { role: 'user', content: 'Parent turn 1' },
          { role: 'assistant', content: 'Working' },
          { role: 'user', content: 'Forked task' },
        ],
      }),
    );
    const parentReq = captured[parentStart]!;
    const forkReq = captured[parentStart + 1]!;
    expect(forkReq.body.prompt_cache_key).toBe(parentReq.body.prompt_cache_key);
    expect(forkReq.headers['session-id']).toBe(parentReq.headers['session-id']);
    expect(forkReq.headers['x-openai-subagent']).toBeUndefined();
    expect((forkReq.body.input as Array<Record<string, unknown>>)[0]).toEqual(
      (parentReq.body.input as Array<Record<string, unknown>>)[0],
    );

    // 6. mock-llm-server PrefixContinuityTracker handles instructions: "" + leading developer message.
    const tracker = new PrefixContinuityTracker();
    const t1 = tracker.record(
      '/backend-api/codex/responses',
      {
        model: 'gpt-6.3-astra',
        instructions: '',
        input: parentReq.body.input as unknown[],
      },
      { statusCode: 200, latencyMs: 5 },
    );
    const t2 = tracker.record(
      '/backend-api/codex/responses',
      {
        model: 'gpt-6.3-astra',
        instructions: '',
        input: forkReq.body.input as unknown[],
      },
      { statusCode: 200, latencyMs: 5 },
    );
    expect(t1.cacheKey).toBe('default:bot:bot-1');
    expect(t1.systemDigest).not.toBe('none');
    expect(t1.systemPromptChars).toBe(dmSystem.length);
    expect(t1.rawSystemPrompt).toBe(dmSystem);
    expect(t2.cacheKey).toBe('default:bot:bot-1');
    expect(t2.breakReason).toBe('warm_append');
    expect(t2.matchedPrefixMessages).toBe(2);
    expect(t2.cacheHitRatio).toBeGreaterThan(0);

    // 7. Non-OAuth provider pointing at /backend-api/codex stays on top-level instructions.
    const nonOAuthIdx = captured.length;
    const codexApiKeyProv = createOpenAiResponsesProvider(
      {
        id: 'prov-codex-apikey',
        name: 'Codex Relay',
        apiFormat: 'openai-responses',
        baseUrl: 'https://relay.example.com/backend-api/codex',
        apiKey: 'sk-relay-codex',
      },
      fakeFetch,
    );
    await collectEvents(
      codexApiKeyProv.stream({
        model: 'gpt-6.3-astra',
        promptCache: true,
        metadata: { agentId: 'conv-non-oauth', botId: 'bot-1' },
        messages: [
          { role: 'system', content: 'Relay sys' },
          { role: 'user', content: 'Hi relay' },
        ],
      }),
    );
    expect(captured[nonOAuthIdx]!.body.instructions).toBe('Relay sys');
    expect(captured[nonOAuthIdx]!.body.input).toEqual([
      { type: 'message', role: 'user', content: 'Hi relay' },
    ]);
  });

  it('keeps messages[0] byte-identical across tasks with distinct agentId, wsRoot, hostname, and roster while retaining volatile context in messages[1]', async () => {
    const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-xtask-a-'));
    const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-xtask-b-'));
    const wsA = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-ws-a-'));
    const wsB = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-ws-b-'));
    const serverA = createHostServer({
      dataDir: tmpA, port: 0, forceDemoLlm: true, boxMode: 'host', hostBoxGuiEnabled: false,
      hostBoxWorkspaceDir: wsA, hostBoxWorkspaceIsolation: 'per-bot', hostBoxFullFs: false,
    });
    const serverB = createHostServer({
      dataDir: tmpB, port: 0, forceDemoLlm: true, boxMode: 'host', hostBoxGuiEnabled: false,
      hostBoxWorkspaceDir: wsB, hostBoxWorkspaceIsolation: 'per-bot', hostBoxFullFs: false,
    });
    cleanups.push(async () => {
      await serverA.stop();
      await serverB.stop();
      fs.rmSync(tmpA, { recursive: true, force: true });
      fs.rmSync(tmpB, { recursive: true, force: true });
      fs.rmSync(wsA, { recursive: true, force: true });
      fs.rmSync(wsB, { recursive: true, force: true });
    });
    const adminA = serverA.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const adminB = serverB.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    serverA.db.saveMemoryConfig({ enabled: false });
    serverB.db.saveMemoryConfig({ enabled: false });
    const mainA = serverA.db.getAgentRecord('main')!;
    const mainB = serverB.db.getAgentRecord('main')!;
    serverA.db.insertAgent({ ...mainA, id: 'bot-task-aaa', name: 'Benchmark', isActive: false });
    serverB.db.insertAgent({ ...mainB, id: 'bot-task-bbb', name: 'Benchmark', isActive: false });
    serverB.db.insertAgent({ ...mainB, id: 'extra-peer-bbb', name: 'ExtraPeer', isActive: false });
    for (const [srv, id] of [[serverA, 'bot-task-aaa'], [serverB, 'bot-task-bbb']] as const) {
      srv.db.updateAgentFields(id, { executionMode: 'single' });
      srv.connectors.setBotToolPermissions(id, {
        defaultLevel: 'deny',
        tools: {
          box_grep: 'allow', box_glob: 'allow', box_list_files: 'allow',
          box_read_files: 'allow', box_apply_edits: 'allow',
          box_read_file: 'allow', box_write_file: 'allow', box_apply_patch: 'allow',
          box_edit_file: 'allow', box_mkdir: 'allow', box_exec: 'deny', await_shell: 'deny',
        },
      });
    }
    const msgsA = serverA.kernel.history.buildChatHistory('bot-task-aaa', serverA.db.getAgentRecord('bot-task-aaa')!, {
      role: 'parent', userId: adminA.id, includeUserTimestamps: true, pinSystemBaseline: true,
    });
    const msgsB = serverB.kernel.history.buildChatHistory('bot-task-bbb', serverB.db.getAgentRecord('bot-task-bbb')!, {
      role: 'parent', userId: adminB.id, includeUserTimestamps: true, pinSystemBaseline: true,
    });
    expect(msgsA[0]!.role).toBe('system');
    expect(msgsB[0]!.role).toBe('system');
    expect(msgsA[0]!.content).toBe(msgsB[0]!.content);
    expect(msgsA[0]!.content).not.toContain(wsA);
    expect(msgsA[0]!.content).not.toContain('bot-task-aaa');
    expect(msgsA[0]!.content).not.toContain('Local date:');
    expect(msgsA[1]!.role).toBe('system');
    expect(msgsB[1]!.role).toBe('system');
    expect(msgsA[1]!.content).toContain(path.resolve(wsA));
    expect(msgsA[1]!.content).toContain('bot-task-aaa');
    expect(msgsA[1]!.content).toContain('Local date:');
    expect(msgsB[1]!.content).toContain(path.resolve(wsB));
    expect(msgsB[1]!.content).toContain('bot-task-bbb');
    expect(msgsB[1]!.content).toContain('ExtraPeer');

    // Group chats keep Mode: Group Chat in messages[0] for speaker/eval routing.
    serverA.db.insertAgent(
      { ...mainA, id: 'grp-1', name: 'BenchRoom', isActive: false, isGroup: true },
      ['main', 'bot-task-aaa'],
    );
    const grpMsgs = serverA.kernel.history.buildChatHistory('grp-1', serverA.db.getAgentRecord('bot-task-aaa')!, {
      role: 'parent', userId: adminA.id, includeUserTimestamps: true, pinSystemBaseline: true,
    });
    expect(grpMsgs[0]!.content).toContain('Mode: Group Chat ("BenchRoom", id: `grp-1`)');
    expect(grpMsgs[0]!.content).not.toContain(wsA);
    expect(grpMsgs[0]!.content).not.toContain('Local date:');
    expect(grpMsgs[1]!.content).toContain(path.resolve(wsA));
    expect(grpMsgs[1]!.content).toContain('Local date:');
    expect(grpMsgs[1]!.content).toContain('Current group chat "BenchRoom" members:');

    // Simulate process restart (empty in-memory pinnedRuntimeTails) with unchanged runtime digest.
    serverA.kernel.history.clearActivatedTools('grp-1');
    const grpAfterRestart = serverA.kernel.history.buildChatHistory('grp-1', serverA.db.getAgentRecord('bot-task-aaa')!, {
      role: 'parent', userId: adminA.id, includeUserTimestamps: true, pinSystemBaseline: true,
    });
    expect(grpAfterRestart[0]).toEqual(grpMsgs[0]);
    expect(grpAfterRestart[1]).toEqual(grpMsgs[1]);
    expect(grpAfterRestart[1]!.content).toContain(path.resolve(wsA));
    expect(grpAfterRestart[1]!.content).toContain('Local date:');
    expect(grpAfterRestart[1]!.content).toContain('Current group chat "BenchRoom" members:');

    // Truly legacy combined group baselines (already containing volatile sections) must not duplicate messages[1].
    const legacyKey = 'grp-1:bot-task-aaa:parent:chat';
    const existingBaseline = serverA.db.getPromptBaseline(legacyKey)!;
    serverA.db.upsertPromptBaseline({
      ...existingBaseline,
      pinnedSystemPrompt: `${existingBaseline.pinnedSystemPrompt}\n\n## Current date & time zone\n- Time zone: UTC\n- Local date: 2026-01-01`,
    });
    serverA.kernel.history.clearActivatedTools('grp-1');
    const legacyGrpMsgs = serverA.kernel.history.buildChatHistory('grp-1', serverA.db.getAgentRecord('bot-task-aaa')!, {
      role: 'parent', userId: adminA.id, includeUserTimestamps: true, pinSystemBaseline: true,
    });
    expect(legacyGrpMsgs.filter((m) => m.role === 'system')).toHaveLength(1);
    expect(legacyGrpMsgs[0]!.content).toContain('## Current date & time zone');
  });

  it('preserves all leading system messages when truncating long worker transcripts', () => {
    const dualSys = [
      { role: 'system' as const, content: 'static-sys' },
      { role: 'system' as const, content: 'volatile-sys' },
      ...Array.from({ length: 159 }, (_, i) => ({ role: 'user' as const, content: `turn-${i}` })),
    ];
    expect(dualSys).toHaveLength(161);
    const truncatedDual = truncateWorkerMessagesForPersistence(dualSys);
    expect(truncatedDual).toHaveLength(160);
    expect(truncatedDual[0]).toEqual(dualSys[0]);
    expect(truncatedDual[1]).toEqual(dualSys[1]);
    expect(truncatedDual[2]!.content).toBe('turn-1');
    expect(truncatedDual.at(-1)!.content).toBe('turn-158');

    const singleSys = [
      { role: 'system' as const, content: 'only-sys' },
      ...Array.from({ length: 160 }, (_, i) => ({ role: 'user' as const, content: `turn-${i}` })),
    ];
    const truncatedSingle = truncateWorkerMessagesForPersistence(singleSys);
    expect(truncatedSingle).toHaveLength(160);
    expect(truncatedSingle[0]).toEqual(singleSys[0]);
    expect(truncatedSingle[1]!.content).toBe('turn-1');

    const exactLimit = dualSys.slice(0, 160);
    expect(truncateWorkerMessagesForPersistence(exactLimit)).toBe(exactLimit);
  });

  it('hashes all leading system messages in PrefixContinuityTracker and flags tail mutations as system_changed', () => {
    const tracker = new PrefixContinuityTracker();
    const sysStatic = { role: 'system', content: 'static base' };
    const expectedSingleDigest = createHash('sha256').update(JSON.stringify(sysStatic)).digest('hex').slice(0, 16);

    const single = tracker.record('/v1/chat/completions', {
      prompt_cache_key: 'single-key',
      messages: [sysStatic, { role: 'user', content: 'hi' }],
    }, { statusCode: 200, latencyMs: 5 });
    expect(single.systemDigest).toBe(expectedSingleDigest);

    const dualBase = tracker.record('/v1/chat/completions', {
      prompt_cache_key: 'dual-key',
      messages: [
        sysStatic,
        { role: 'system', content: 'workspace: /a' },
        { role: 'user', content: 'hi' },
      ],
    }, { statusCode: 200, latencyMs: 5 });
    expect(dualBase.breakReason).toBe('cold_start');
    expect(dualBase.systemDigest).not.toBe(expectedSingleDigest);

    const dualWarm = tracker.record('/v1/chat/completions', {
      prompt_cache_key: 'dual-key',
      messages: [
        sysStatic,
        { role: 'system', content: 'workspace: /a' },
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'next' },
      ],
    }, { statusCode: 200, latencyMs: 5 });
    expect(dualWarm.breakReason).toBe('warm_append');
    expect(dualWarm.systemDigest).toBe(dualBase.systemDigest);

    const dualTailMutated = tracker.record('/v1/chat/completions', {
      prompt_cache_key: 'dual-key',
      messages: [
        sysStatic,
        { role: 'system', content: 'workspace: /b' },
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'next' },
      ],
    }, { statusCode: 200, latencyMs: 5 });
    expect(dualTailMutated.breakReason).toBe('system_changed');
    expect(dualTailMutated.systemDigest).not.toBe(dualBase.systemDigest);
    expect(dualTailMutated.firstMismatchIndex).toBe(1);
    expect(dualTailMutated.estimatedCachedTokens).toBe(0);
  });

  it('emits volatileTail in first user <system-reminder> and shares tenant-scoped cohort cache keys across tasks', async () => {
    const captured: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const fakeFetch = async (url: string | URL, init?: RequestInit) => {
      const headers: Record<string, string> = {};
      if (init?.headers) {
        new Headers(init.headers).forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
      }
      captured.push({ url: String(url), headers, body: JSON.parse(String(init?.body ?? '{}')) });
      const sse = String(url).endsWith('/messages')
        ? [
            'event: message_start',
            `data: ${JSON.stringify({ type: 'message_start', message: { model: 'deepseek-chat', usage: { input_tokens: 100, output_tokens: 0 } } })}`,
            'event: message_delta',
            `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } })}`,
            'event: message_stop',
            'data: {"type":"message_stop"}',
          ].join('\n') + '\n\n'
        : String(url).endsWith('/responses')
          ? `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 100, output_tokens: 1 } } })}\n\n`
          : `data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;
      return new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } });
    };

    const longStatic = `Static policy block.\n${'Keep prefix byte-identical across tasks. '.repeat(25)}`;
    expect(longStatic.length).toBeGreaterThanOrEqual(512);
    const expectedAliceKey = computeCohortPromptCacheKey('auto/deepseek-v4.1-flash', longStatic, { tenantKey: 'alice' });

    const chatProv = createOpenAiChatProvider(
      { id: 'relay-chat', name: 'Relay', apiFormat: 'openai', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-test' },
      fakeFetch as typeof fetch,
    );

    // 1. Two distinct agents for same tenant share 1 static system msg, cohort prompt_cache_key, and session-id.
    await collectEvents(
      chatProv.stream({
        model: 'auto/deepseek-v4.1-flash',
        promptCache: true,
        metadata: { agentId: 'bot-task-aaa', botId: 'bot-task-aaa', tenantKey: 'alice' },
        messages: [
          { role: 'system', content: longStatic },
          { role: 'system', content: 'Workspace: /tmp/ws-a\nSession: bot-task-aaa', volatileTail: true },
          { role: 'user', content: 'Task A prompt' },
        ],
      }),
    );
    await collectEvents(
      chatProv.stream({
        model: 'auto/deepseek-v4.1-flash',
        promptCache: true,
        metadata: { agentId: 'bot-task-bbb', botId: 'bot-task-bbb', tenantKey: 'alice' },
        messages: [
          { role: 'system', content: longStatic },
          { role: 'system', content: 'Workspace: /tmp/ws-b\nSession: bot-task-bbb', volatileTail: true },
          { role: 'user', content: 'Task B prompt' },
        ],
      }),
    );
    const reqA = captured[0]!;
    const reqB = captured[1]!;
    const msgsA = reqA.body.messages as Array<{ role: string; content: unknown }>;
    const msgsB = reqB.body.messages as Array<{ role: string; content: unknown }>;
    expect(msgsA.filter((m) => m.role === 'system')).toHaveLength(1);
    expect(msgsB.filter((m) => m.role === 'system')).toHaveLength(1);
    expect(msgsA[0]).toEqual(msgsB[0]);
    expect(msgsA[1]).toEqual({
      role: 'user',
      content: '<system-reminder>\nWorkspace: /tmp/ws-a\nSession: bot-task-aaa\n</system-reminder>\n\nTask A prompt',
    });
    expect(msgsB[1]).toEqual({
      role: 'user',
      content: '<system-reminder>\nWorkspace: /tmp/ws-b\nSession: bot-task-bbb\n</system-reminder>\n\nTask B prompt',
    });
    expect(reqA.body.prompt_cache_key).toBe(expectedAliceKey);
    expect(reqB.body.prompt_cache_key).toBe(expectedAliceKey);
    expect(reqA.headers['session-id']).toBe(expectedAliceKey);
    expect(reqB.headers['session-id']).toBe(expectedAliceKey);

    // 2. Different tenant gets an isolated cohort key and session-id.
    await collectEvents(
      chatProv.stream({
        model: 'auto/deepseek-v4.1-flash',
        promptCache: true,
        metadata: { agentId: 'bot-task-ccc', botId: 'bot-task-ccc', tenantKey: 'bob' },
        messages: [
          { role: 'system', content: longStatic },
          { role: 'system', content: 'Workspace: /tmp/ws-c', volatileTail: true },
          { role: 'user', content: 'Task C prompt' },
        ],
      }),
    );
    expect(captured[2]!.body.prompt_cache_key).not.toBe(expectedAliceKey);
    expect(captured[2]!.headers['session-id']).not.toBe(expectedAliceKey);

    // 3. Compaction summary system message does NOT rotate prompt_cache_key/session-id OR break single static system prefix.
    await collectEvents(
      chatProv.stream({
        model: 'auto/deepseek-v4.1-flash',
        promptCache: true,
        metadata: { agentId: 'bot-task-aaa', botId: 'bot-task-aaa', tenantKey: 'alice' },
        messages: [
          { role: 'system', content: longStatic },
          { role: 'system', content: 'Workspace: /tmp/ws-a\nSession: bot-task-aaa', volatileTail: true },
          { role: 'system', content: 'Prior conversation summary:\n- earlier turn' },
          { role: 'user', content: 'Follow-up after compaction' },
        ],
      }),
    );
    expect(captured[3]!.body.prompt_cache_key).toBe(expectedAliceKey);
    expect(captured[3]!.headers['session-id']).toBe(expectedAliceKey);
    const cmpMsgs = captured[3]!.body.messages as Array<{ role: string; content: string }>;
    expect(cmpMsgs.filter((m) => m.role === 'system')).toHaveLength(1);
    expect(cmpMsgs[0]!.content).toBe(longStatic);
    expect(cmpMsgs[1]!.role).toBe('user');
    expect(cmpMsgs[1]!.content).toContain('Prior conversation summary:');

    // 4. Multimodal user message preserves single combined text part + image_url part.
    await collectEvents(
      chatProv.stream({
        model: 'auto/deepseek-v4.1-flash',
        promptCache: true,
        metadata: { agentId: 'bot-mm', tenantKey: 'alice' },
        messages: [
          { role: 'system', content: longStatic },
          { role: 'system', content: 'Workspace: /tmp/ws-mm', volatileTail: true },
          { role: 'user', content: 'Describe this', images: [{ mimeType: 'image/png', base64: 'AAAA' }] },
        ],
      }),
    );
    const mmMsgs = captured[4]!.body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(mmMsgs[1]!.role).toBe('user');
    expect(mmMsgs[1]!.content).toEqual([
      { type: 'text', text: '<system-reminder>\nWorkspace: /tmp/ws-mm\n</system-reminder>\n\nDescribe this' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ]);

    // 5. ROKBOT_COHORT_CACHE_KEY=0 opts out back to per-agent keys.
    const prevEnv = process.env.ROKBOT_COHORT_CACHE_KEY;
    process.env.ROKBOT_COHORT_CACHE_KEY = '0';
    try {
      await collectEvents(
        chatProv.stream({
          model: 'auto/deepseek-v4.1-flash',
          promptCache: true,
          metadata: { agentId: 'bot-optout-a', tenantKey: 'alice' },
          messages: [
            { role: 'system', content: longStatic },
            { role: 'system', content: 'Workspace: /tmp/a', volatileTail: true },
            { role: 'user', content: 'Hi' },
          ],
        }),
      );
      await collectEvents(
        chatProv.stream({
          model: 'auto/deepseek-v4.1-flash',
          promptCache: true,
          metadata: { agentId: 'bot-optout-b', tenantKey: 'alice' },
          messages: [
            { role: 'system', content: longStatic },
            { role: 'system', content: 'Workspace: /tmp/b', volatileTail: true },
            { role: 'user', content: 'Hi' },
          ],
        }),
      );
    } finally {
      if (prevEnv === undefined) delete process.env.ROKBOT_COHORT_CACHE_KEY;
      else process.env.ROKBOT_COHORT_CACHE_KEY = prevEnv;
    }
    expect(captured[5]!.body.prompt_cache_key).not.toBe(captured[6]!.body.prompt_cache_key);
    expect(captured[5]!.body.prompt_cache_key).not.toBe(expectedAliceKey);

    // 6. OpenAI Responses: non-Codex shares cohort key and keeps instructions pure; Codex OAuth stays per-session UUID.
    const respRelay = createOpenAiResponsesProvider(
      { id: 'relay-resp', name: 'Relay Resp', apiFormat: 'openai-responses', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-test' },
      fakeFetch as typeof fetch,
    );
    await collectEvents(
      respRelay.stream({
        model: 'gpt-6.3-astra',
        promptCache: true,
        metadata: { agentId: 'resp-a', tenantKey: 'alice' },
        messages: [
          { role: 'system', content: longStatic },
          { role: 'system', content: 'Workspace: /tmp/ra', volatileTail: true },
          { role: 'user', content: 'Resp A' },
        ],
      }),
    );
    await collectEvents(
      respRelay.stream({
        model: 'gpt-6.3-astra',
        promptCache: true,
        metadata: { agentId: 'resp-b', tenantKey: 'alice' },
        messages: [
          { role: 'system', content: longStatic },
          { role: 'system', content: 'Workspace: /tmp/rb', volatileTail: true },
          { role: 'user', content: 'Resp B' },
        ],
      }),
    );
    expect(captured[7]!.body.instructions).toBe(longStatic);
    expect(captured[8]!.body.instructions).toBe(longStatic);
    expect((captured[7]!.body.input as Array<{ role: string; content: string }>)[0]!.content).toBe(
      '<system-reminder>\nWorkspace: /tmp/ra\n</system-reminder>\n\nResp A',
    );
    expect(captured[7]!.body.prompt_cache_key).toBe(captured[8]!.body.prompt_cache_key);

    const codexOAuth = createOpenAiResponsesProvider(
      {
        id: 'codex-oauth',
        name: 'Codex OAuth',
        apiFormat: 'openai-responses',
        baseUrl: 'https://chatgpt.com/backend-api/codex',
        apiKey: 'sk-oauth-test',
        authMode: 'oauth',
      },
      fakeFetch as typeof fetch,
    );
    await collectEvents(
      codexOAuth.stream({
        model: 'gpt-6.3-astra',
        promptCache: true,
        metadata: { agentId: 'codex-a', tenantKey: 'alice' },
        messages: [
          { role: 'system', content: longStatic },
          { role: 'system', content: 'Workspace: /tmp/ca', volatileTail: true },
          { role: 'user', content: 'Codex A' },
        ],
      }),
    );
    await collectEvents(
      codexOAuth.stream({
        model: 'gpt-6.3-astra',
        promptCache: true,
        metadata: { agentId: 'codex-b', tenantKey: 'alice' },
        messages: [
          { role: 'system', content: longStatic },
          { role: 'system', content: 'Workspace: /tmp/cb', volatileTail: true },
          { role: 'user', content: 'Codex B' },
        ],
      }),
    );
    expect(captured[9]!.body.prompt_cache_key).not.toBe(captured[10]!.body.prompt_cache_key);
    expect(String(captured[9]!.body.prompt_cache_key)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );

    // 7. DeepSeek over Anthropic Messages API moves volatileTail into leading user <system-reminder> block.
    const anthropicProv = createAnthropicProvider(
      { id: 'ds-anth', name: 'DS Anth', apiFormat: 'anthropic', baseUrl: 'https://relay.example.com', apiKey: 'sk-test' },
      fakeFetch as typeof fetch,
    );
    await collectEvents(
      anthropicProv.stream({
        model: 'deepseek-v4.1-flash',
        promptCache: true,
        messages: [
          { role: 'system', content: longStatic },
          { role: 'system', content: 'Workspace: /tmp/ds-a', volatileTail: true },
          { role: 'user', content: 'DS prompt' },
        ],
      }),
    );
    const anthBody = captured[11]!.body;
    expect(anthBody.system).toEqual([
      { type: 'text', text: longStatic, cache_control: { type: 'ephemeral' } },
    ]);
    const anthMsgs = anthBody.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(anthMsgs[0]!.role).toBe('user');
    expect(anthMsgs[0]!.content[0]).toEqual({
      type: 'text',
      text: '<system-reminder>\nWorkspace: /tmp/ds-a\n</system-reminder>',
    });
    expect(anthMsgs[0]!.content[1]).toEqual({
      type: 'text',
      text: 'DS prompt',
      cache_control: { type: 'ephemeral' },
    });

    // 8. Missing tenantKey and isolated non-fork workers stay on per-agent keys (never global cohort).
    await collectEvents(
      chatProv.stream({
        model: 'auto/deepseek-v4.1-flash',
        promptCache: true,
        metadata: { agentId: 'no-tenant-a' },
        messages: [{ role: 'system', content: longStatic }, { role: 'user', content: 'Hi A' }],
      }),
    );
    await collectEvents(
      chatProv.stream({
        model: 'auto/deepseek-v4.1-flash',
        promptCache: true,
        metadata: { agentId: 'no-tenant-b' },
        messages: [{ role: 'system', content: longStatic }, { role: 'user', content: 'Hi B' }],
      }),
    );
    expect(captured[12]!.body.prompt_cache_key).not.toBe(captured[13]!.body.prompt_cache_key);

    await collectEvents(
      chatProv.stream({
        model: 'auto/deepseek-v4.1-flash',
        promptCache: true,
        metadata: { agentId: 'parent-1', tenantKey: 'alice', subagentId: 'worker-1', forkShareParentCache: false },
        messages: [{ role: 'system', content: longStatic }, { role: 'user', content: 'Work' }],
      }),
    );
    expect(captured[14]!.body.prompt_cache_key).not.toBe(expectedAliceKey);
  });

  it('shares parent prompt prefix, tools, and cache key across persisted webhook automation turns and isolates customized automation prompts', async () => {
    const mockLlm = await startMockOpenAiChatServer((_body, callIndex) => ({
      text: `Reply ${callIndex}`,
    }));
    cleanups.push(mockLlm.close);
    const { server, admin } = await makeHostWithMockLlm(mockLlm.url);

    // Interactive Turn 1
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Hello interactive', clientNonce: 'wh-t1' });
    await server.kernel.drainAgent('main');
    // Persisted webhook Turn 2 (default automation contract)
    const webhookPrompt = '[Inbound Webhook Payload]\n{"event":"ping"}';
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: webhookPrompt, clientNonce: 'wh-t2', role: 'automation' });
    await server.kernel.drainAgent('main');
    // Interactive Turn 3
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Follow up interactive', clientNonce: 'wh-t3' });
    await server.kernel.drainAgent('main');

    expect(mockLlm.bodies).toHaveLength(3);
    const [t1, t2, t3] = mockLlm.bodies;
    expect(t2!.messages[0]).toEqual(t1!.messages[0]);
    expect(t3!.messages[0]).toEqual(t1!.messages[0]);
    expect(t2!.tools).toEqual(t1!.tools);
    expect(t3!.tools).toEqual(t1!.tools);
    // Shared prefixCacheKey map has only the parent chat slot (no split automation key).
    const cacheMap = (server.kernel as unknown as { sentPrefixStates: Map<string, unknown> }).sentPrefixStates;
    expect([...cacheMap.keys()]).toEqual(['main:main:chat']);
    // Warm append from T1 into T2
    expect(t2!.messages.slice(0, t1!.messages.length)).toEqual(t1!.messages);
    // Reminder is placed BEFORE the persisted webhook payload so overflow compaction keeps the webhook final.
    const t2Last = String(t2!.messages.at(-1)?.content ?? '');
    const t2Prev = String(t2!.messages.at(-2)?.content ?? '');
    expect(t2Last).toContain(webhookPrompt);
    expect(t2Last).not.toContain('<system-reminder>');
    expect(t2Prev).toContain('<system-reminder>');
    expect(t2Prev).toContain('Automation execution contract');
    // Turn 3 keeps warm prefix with zero rebuild
    expect(server.kernel.inspectContext('main').promptCache?.rebuildReason).toBe('none');
    expect(t3!.messages.slice(0, t2!.messages.length)).toEqual(t2!.messages);

    // Non-loopback provider sends an identical non-empty prompt_cache_key for both turns.
    const sentKeys: Array<string | undefined> = [];
    const nonLoopProv = createOpenAiChatProvider(
      { id: 'p-nonloop', name: 'Relay', apiFormat: 'openai', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-test' },
      async (_url, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { prompt_cache_key?: string };
        sentKeys.push(parsed.prompt_cache_key);
        return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    );
    await collectEvents(nonLoopProv.stream({ model: 'gpt-5', promptCache: true, metadata: { agentId: 'main', tenantKey: admin.id }, messages: t1!.messages as never }));
    await collectEvents(nonLoopProv.stream({ model: 'gpt-5', promptCache: true, metadata: { agentId: 'main', tenantKey: admin.id }, messages: t2!.messages as never }));
    expect(sentKeys[0]).toBeTruthy();
    expect(sentKeys[1]).toBe(sentKeys[0]);

    // Customized Admin UI automation prompt stays isolated in :automation:chat and never leaks into interactive chat.
    const customContract = 'CUSTOM_AUTOMATION_RULE_XYZ: always answer with one line.';
    server.kernel['prompts'].settingsStore.save('automation', { content: customContract });
    const mainAgent = server.db.getAgentRecord('main')!;
    expect(server.kernel['history'].canAutomationShareParentPrefix('main', mainAgent, { userId: admin.id })).toBe(false);
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: '[Inbound Webhook Payload]\n{"event":"custom"}', clientNonce: 'wh-t4', role: 'automation' });
    await server.kernel.drainAgent('main');
    const t4 = mockLlm.bodies[3]!;
    expect(String(t4.messages[0]!.content)).toContain(customContract);
    expect(t4.messages[0]).not.toEqual(t1!.messages[0]);

    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Normal chat after custom auto', clientNonce: 'wh-t5' });
    await server.kernel.drainAgent('main');
    const t5 = mockLlm.bodies[4]!;
    expect(t5.messages[0]).toEqual(t1!.messages[0]);
    expect(JSON.stringify(t5.messages)).not.toContain(customContract);
  });

  it('falls back to isolated automation prompt for distinct routes (even in cooldown), demo mode, or dual-brain frontdesk', async () => {
    const mockLlm = await startMockOpenAiChatServer((_body, callIndex) => ({
      text: `Reply ${callIndex}`,
    }));
    cleanups.push(mockLlm.close);
    const { server, admin } = await makeHostWithMockLlm(mockLlm.url);

    // Case A: distinct automation route model/profile (with fallback matching automation + primary in cooldown)
    server.db.saveModelConfig({
      providers: [
        { id: 'mock-prov', name: 'Mock Provider', apiFormat: 'openai', baseUrl: mockLlm.url, apiKey: 'sk-test-123456' },
      ],
      profiles: [
        { id: 'mock-main', name: 'Main', providerId: 'mock-prov', model: 'mock-main-model' },
        { id: 'mock-auto', name: 'Auto', providerId: 'mock-prov', model: 'mock-auto-model' },
      ],
      defaultRoute: { profileId: 'mock-main', fallbacks: [{ profileId: 'mock-auto' }] },
      scenarioRoutes: { automation: { profileId: 'mock-auto' } },
    });
    server.router.reloadFromDb();
    (server.router as unknown as { routeCooldownUntil: Map<string, number> }).routeCooldownUntil.set(
      'mock-main',
      Date.now() + 60_000,
    );

    const mainAgent = server.db.getAgentRecord('main')!;
    expect(server.kernel['history'].canAutomationShareParentPrefix('main', mainAgent, { userId: admin.id })).toBe(false);

    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Hi main', clientNonce: 'iso-1' });
    await server.kernel.drainAgent('main');
    await server.kernel.runHiddenTurn('main', admin.id, 'Run isolated cron', { role: 'automation' });
    await server.kernel.drainAgent('main');

    expect(mockLlm.bodies).toHaveLength(2);
    expect(String(mockLlm.bodies[1]!.messages[0]!.content)).toContain('automated routine');
    expect(mockLlm.bodies[1]!.messages[0]).not.toEqual(mockLlm.bodies[0]!.messages[0]);

    // Case B: dual-brain frontdesk enabled (same route for parent & automation)
    server.db.saveModelConfig({
      providers: [
        { id: 'mock-prov', name: 'Mock Provider', apiFormat: 'openai', baseUrl: mockLlm.url, apiKey: 'sk-test-123456' },
      ],
      profiles: [
        { id: 'mock-main', name: 'Main', providerId: 'mock-prov', model: 'mock-main-model' },
      ],
      defaultRoute: { profileId: 'mock-main' },
    });
    server.router.reloadFromDb();
    const dualSpy = vi.spyOn(server.kernel, 'isDualBrainFrontdeskEnabled').mockReturnValue(true);
    expect(server.kernel['history'].canAutomationShareParentPrefix('main', mainAgent, { userId: admin.id })).toBe(false);
    dualSpy.mockRestore();

    // Case C: demo mode keeps automation isolated from parent contract keywords
    const demoHost = await makeHostWithMockLlm();
    const demoMain = demoHost.server.db.getAgentRecord('main')!;
    expect(demoHost.server.kernel['history'].canAutomationShareParentPrefix('main', demoMain, { userId: demoHost.admin.id })).toBe(false);
  });

  it('preserves turnContinuation and mid-turn reasoning across screenshot evictions past 8 images', async () => {
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const raw: Array<Parameters<typeof planContext>[0][number]> = [
      { role: 'system', content: 'System' },
      { role: 'user', content: 'Inspect all screenshots' },
    ];
    for (let i = 1; i <= 9; i++) {
      raw.push({
        role: 'assistant',
        content: '',
        reasoning: `r${i}`,
        reasoningOrigin: { providerId: 'p', model: 'm', apiFormat: 'openai' },
        toolCalls: [{ id: `tc_${i}`, name: 'box_screenshot', arguments: {} }],
      });
      raw.push({ role: 'tool', toolCallId: `tc_${i}`, name: 'box_screenshot', content: '{"ok":true}' });
      raw.push(
        turnReminder({
          role: 'user',
          content: TOOL_SCREENSHOT_OBSERVATION_PREFIX,
          images: [{ mimeType: 'image/png', base64: pngBase64 }],
        }),
      );
    }
    const plan = await planContext(raw, { maxContextTokens: 128_000 });
    expect(plan.rebuildReason).toBe('image_batch_evicted');
    const evictedObs = plan.messages.find(
      (m) => m.role === 'user' && m.content.includes(TOOL_SCREENSHOT_OBSERVATION_PREFIX),
    );
    expect(evictedObs && evictedObs.role === 'user' ? evictedObs.turnContinuation : false).toBe(true);
    const keptReasonings = plan.messages
      .filter((m) => m.role === 'assistant' && m.reasoning)
      .map((m) => (m as { reasoning?: string }).reasoning);
    expect(keptReasonings).toEqual(['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9']);
  });

  it('does not skip genuine user prompts that start with <system-reminder>', async () => {
    const mockLlm = await startMockOpenAiChatServer(() => ({ text: 'Answered user prompt.' }));
    cleanups.push(mockLlm.close);
    const { server, admin } = await makeHostWithMockLlm(mockLlm.url);
    const userText = '<system-reminder>user pasted note</system-reminder>\nWhat is the actual question?';
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: userText, clientNonce: 'sr-user-1' });
    await server.kernel.drainAgent('main');
    expect(mockLlm.bodies).toHaveLength(1);
    expect(String(mockLlm.bodies[0]!.messages.at(-1)?.content ?? '')).toContain(userText);
  });

  it('does not feed send_file images back into LLM vision context or bust KV cache past 8 images', async () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    let filePaths: string[] = [];
    const mockLlm = await startMockOpenAiChatServer((_body, callIndex) => {
      if (callIndex < 10) {
        return {
          toolCalls: [
            {
              id: `send_img_${callIndex}`,
              name: 'send_file',
              arguments: { path: filePaths[callIndex]!, caption: `shot ${callIndex}` },
            },
          ],
        };
      }
      return { text: 'All 10 images sent.' };
    });
    cleanups.push(mockLlm.close);

    const { server, admin } = await makeHostWithMockLlm(mockLlm.url);
    server.db.setHostSettings(admin.id, 'admin', { localToolPermission: 'always', autoReviewMode: 'off' });
    server.connectors.setBotToolPermissions('main', { tools: { send_file: 'allow' } });
    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    filePaths = Array.from({ length: 10 }, (_, i) => {
      const p = path.join(attDir, `out-${i}.png`);
      fs.writeFileSync(p, png);
      return p;
    });

    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Send all 10 PNGs', clientNonce: 'sf-10' });
    await server.kernel.drainAgent('main');

    expect(mockLlm.bodies).toHaveLength(11);
    for (let i = 0; i < mockLlm.bodies.length; i++) {
      const serialized = JSON.stringify(mockLlm.bodies[i]!.messages);
      expect(serialized).not.toContain(TOOL_SCREENSHOT_OBSERVATION_PREFIX);
      expect(serialized).not.toContain('data:image/png');
      if (i > 0) {
        const prev = mockLlm.bodies[i - 1]!;
        expect(mockLlm.bodies[i]!.messages.slice(0, prev.messages.length)).toEqual(prev.messages);
      }
    }
    expect(server.kernel.inspectContext('main').promptCache?.rebuildReason).toBe('none');
    const tail = server.db.getTranscriptTail('main', undefined, 100).entries;
    const imageBubbles = tail.filter(
      (e) => e.kind === 'send-message' && (e as { message?: { type?: string } }).message?.type === 'image',
    );
    expect(imageBubbles).toHaveLength(10);
  });

  it('keeps real vision observations KV-warm across turn boundaries and preserves mid-turn reasoning', async () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const mockLlm = await startMockOpenAiChatServer((_body, callIndex) => {
      if (callIndex === 0) {
        return {
          reasoning: 'Checking desktop screenshot first.',
          toolCalls: [{ id: 'tc_shot_1', name: 'box_screenshot', arguments: {} }],
        };
      }
      if (callIndex === 1) return { text: 'I see the screen.' };
      return { text: 'Follow-up answered.' };
    });
    cleanups.push(mockLlm.close);

    const { server, admin } = await makeHostWithMockLlm(mockLlm.url);
    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    const shotPath = path.join(attDir, 'desktop-shot.png');
    fs.writeFileSync(shotPath, png);

    vi.spyOn(server.kernel.tools, 'execute').mockImplementationOnce(async () => ({
      output: { ok: true, width: 1, height: 1, attachedToVision: true },
      isError: false,
      visionAttachments: [
        { path: shotPath, mimeType: 'image/png', width: 1, height: 1, sizeBytes: png.length },
      ],
    }));

    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Inspect screen', clientNonce: 'vis-1' });
    await server.kernel.drainAgent('main');
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Now summarize', clientNonce: 'vis-2' });
    await server.kernel.drainAgent('main');

    expect(mockLlm.bodies).toHaveLength(3);
    const step2 = mockLlm.bodies[1]!;
    const turn2 = mockLlm.bodies[2]!;
    // Step 2 includes the vision observation AND preserves step 1's reasoning (turnContinuation: true)
    expect(JSON.stringify(step2.messages)).toContain(TOOL_SCREENSHOT_OBSERVATION_PREFIX);
    const step1Assistant = step2.messages.find((m) => m.role === 'assistant' && m.tool_calls?.length);
    expect((step1Assistant as { reasoning_content?: string } | undefined)?.reasoning_content).toBe(
      'Checking desktop screenshot first.',
    );
    // Turn 2 reuses Turn 1 step 2's wire prefix without window_stepped rebuild
    // (unsigned reasoning from the previous completed turn is intentionally omitted for Chat Completions).
    expect(server.kernel.inspectContext('main').promptCache?.rebuildReason).toBe('none');
    const stripPriorUnsignedReasoning = (msgs: RecordedChatBody['messages']) =>
      msgs.map((m) => {
        const copy = { ...m } as Record<string, unknown>;
        delete copy.reasoning_content;
        return copy;
      });
    expect(stripPriorUnsignedReasoning(turn2.messages.slice(0, step2.messages.length))).toEqual(
      stripPriorUnsignedReasoning(step2.messages),
    );
  });
});
