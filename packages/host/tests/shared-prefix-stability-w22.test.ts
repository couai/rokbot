import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectorsManager } from '../src/connectors/manager.js';
import type { ChatHistory } from '../src/kernel/chat-history.js';
import { isContextReminder, planContext } from '../src/kernel/context-planner.js';
import type { ChatMessage, FetchLike } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';

interface RecordedChatBody {
  model?: string;
  tools?: Array<{ type: string; function: { name: string; description: string; parameters: unknown } }>;
  messages: Array<{
    role: string;
    content: unknown;
    tool_calls?: unknown[];
    tool_call_id?: string;
  }>;
}

const cleanups: Array<() => Promise<void> | void> = [];
const origFetch = globalThis.fetch;

afterEach(async () => {
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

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
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
      }
      res.write(
        `data: ${JSON.stringify({
          choices: [],
          usage: {
            prompt_tokens: 10_000,
            completion_tokens: 10,
            prompt_tokens_details: { cached_tokens: 9_000 },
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

async function makeHostWithMockLlm(baseUrl?: string) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w22-shared-prefix-'));
  const server: HostServer = createHostServer({
    dataDir: tmpDir,
    port: 0,
    forceDemoLlm: !baseUrl,
  });
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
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
  const history = (server.kernel as unknown as { history: ChatHistory }).history;
  return { server, admin, history };
}

function makeTempDb(): { db: HostDatabase; memberId: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w22-conn-mgr-'));
  const db = new HostDatabase(dir);
  const now = Date.now();
  const memberId = 'member-w22e';
  db.insertUser({
    id: memberId,
    username: 'member',
    displayName: 'Member',
    role: 'member',
    passwordHash: 'hash',
    avatarDataUrl: null,
    createdAtMs: now,
    updatedAtMs: now,
  });
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { db, memberId };
}

function mockHttpsRequestPinnedCapture(
  handler: (url: URL, opts: https.RequestOptions, body: string) => {
    status: number;
    headers?: Record<string, string>;
    body: string;
  },
) {
  const capturedLookups: Array<{ url: string; pinnedAddresses: Array<{ address: string; family?: number }> }> = [];
  vi.spyOn(https, 'request').mockImplementation((urlInput, opts, cb) => {
    const urlObj = urlInput instanceof URL ? urlInput : new URL(String(urlInput));
    const reqOpts = (opts ?? {}) as https.RequestOptions;
    const pinned: Array<{ address: string; family?: number }> = [];
    if (typeof reqOpts.lookup === 'function') {
      reqOpts.lookup(urlObj.hostname, { all: true } as never, (_err, addrs) => {
        if (Array.isArray(addrs)) {
          for (const a of addrs) pinned.push({ address: a.address, family: a.family });
        }
      });
    }
    capturedLookups.push({ url: urlObj.toString(), pinnedAddresses: pinned });

    const chunks: Buffer[] = [];
    const req = new EventEmitter() as http.ClientRequest & {
      write: (chunk: unknown) => boolean;
      end: (chunk?: unknown) => void;
    };
    req.write = (chunk: unknown) => {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    };
    req.end = (chunk?: unknown) => {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      const reply = handler(urlObj, reqOpts, Buffer.concat(chunks).toString('utf8'));
      const readable = Readable.from(reply.body ? [Buffer.from(reply.body)] : []);
      const res = Object.assign(readable, {
        statusCode: reply.status,
        headers: reply.headers ?? { 'content-type': 'application/json' },
      });
      (cb as (r: http.IncomingMessage) => void)(res as unknown as http.IncomingMessage);
    };
    return req;
  });
  return capturedLookups;
}

describe('Wave 22E: shared-prefix stability & pendingAnchoredRuntimeDelta turnReminder', () => {
  it('wraps unanchored pendingAnchoredRuntimeDelta with turnReminder so context-planner preserves lastUserIndex and reasoning', async () => {
    const { server, admin, history } = await makeHostWithMockLlm();
    const bot = server.db.getAgentRecord('main')!;

    // Turn 1 establishes baseline
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'u-w22e-1',
      role: 'user',
      content: 'Start task',
      timestampMs: 1000,
    });
    const t1Msgs = history.buildChatHistory('main', bot, {
      role: 'parent',
      userId: admin.id,
      includeUserTimestamps: true,
      pinSystemBaseline: true,
    });
    expect(t1Msgs.length).toBeGreaterThanOrEqual(2);

    // Mid-turn tool call + tool result leaves no trailing user message, so a runtime delta has anchorEntryId === undefined
    server.db.appendTranscriptEntry('main', {
      kind: 'tool-call',
      id: 'tc-w22e-1',
      toolCallId: 'call_1',
      name: 'ReadNote',
      arguments: { path: 'a.md' },
      timestampMs: 1100,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'tool-result',
      id: 'tr-w22e-1',
      toolCallId: 'call_1',
      name: 'ReadNote',
      output: 'note body',
      isError: false,
      timestampMs: 1200,
    });
    server.db.mutateAgentTask('main', { op: 'create', key: 't-mid', title: 'Mid-turn task update', status: 'in_progress' });

    const midTurnMsgs = history.buildChatHistory('main', bot, {
      role: 'parent',
      userId: admin.id,
      includeUserTimestamps: true,
      pinSystemBaseline: true,
    });

    const trailingDelta = midTurnMsgs.at(-1)!;
    expect(trailingDelta.role).toBe('user');
    expect(String(trailingDelta.content)).toContain('Mid-turn task update');
    expect(isContextReminder(trailingDelta)).toBe(true);
    expect(trailingDelta.role === 'user' ? trailingDelta.turnContinuation : false).toBe(true);

    // Verify planContext preserves prior assistant reasoning across the unanchored runtime delta
    const assistantWithReasoning: ChatMessage = {
      role: 'assistant',
      content: '',
      reasoning: 'Need to check note first.',
      reasoningOrigin: { providerId: 'mock-prov', model: 'mock-model', apiFormat: 'openai' },
      toolCalls: [{ id: 'call_1', name: 'ReadNote', arguments: { path: 'a.md' } }],
    };
    const syntheticPlanInput: ChatMessage[] = [
      midTurnMsgs[0]!,
      midTurnMsgs[1]!,
      assistantWithReasoning,
      { role: 'tool', toolCallId: 'call_1', name: 'ReadNote', content: 'note body' },
      trailingDelta,
    ];
    const plan = await planContext(syntheticPlanInput, { maxContextTokens: 128_000 });
    const keptAssistant = plan.messages.find((m) => m.role === 'assistant');
    expect(keptAssistant && keptAssistant.role === 'assistant' ? keptAssistant.reasoning : undefined).toBe(
      'Need to check note first.',
    );
    // contextReminder/turnReminder gets a distinct `reminder:` prefix in sourceHashes
    const deltaSourceHash = plan.nextSentState.sourceHashes.at(-1)!;
    expect(deltaSourceHash.startsWith('reminder:')).toBe(true);
  });

  it('stabilizes external_memory across shared-prefix automation turns with zero delta churn and zero extra prefetch', async () => {
    const mockLlm = await startMockOpenAiChatServer((_body, callIndex) => ({
      text: `Reply ${callIndex}`,
    }));
    cleanups.push(mockLlm.close);

    const { server, admin } = await makeHostWithMockLlm(mockLlm.url);
    const memV1 = '<external-memory-data>\n- User prefers TypeScript.\n</external-memory-data>';
    const memV2 = '<external-memory-data>\n- User switched to Rust.\n</external-memory-data>';
    let currentPrefetch: string | null = memV1;
    const prefetchSpy = vi.spyOn(server.kernel.memoryManager, 'prefetchForTurn').mockImplementation(async () => currentPrefetch);

    // Turn 1: interactive user turn pins parent baseline with external_memory = memV1
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Hello with memory', clientNonce: 'ext-t1' });
    await server.kernel.drainAgent('main');
    expect(prefetchSpy).toHaveBeenCalledTimes(1);

    // Turn 2: shared-prefix automation turn (prefetchForTurn must NOT be called; external_memory preserved from baseline)
    await server.kernel.runHiddenTurn('main', admin.id, 'Check feed quietly.', { role: 'automation' });
    await server.kernel.drainAgent('main');
    expect(prefetchSpy).toHaveBeenCalledTimes(1);

    // Turn 3: interactive user turn with same external_memory -> zero rebuild, zero runtime-context deltas
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Follow up same memory', clientNonce: 'ext-t3' });
    await server.kernel.drainAgent('main');
    expect(prefetchSpy).toHaveBeenCalledTimes(2);

    expect(mockLlm.bodies).toHaveLength(3);
    const [t1, t2Auto, t3User] = mockLlm.bodies;
    expect(t2Auto!.messages[0]).toEqual(t1!.messages[0]);
    expect(String(t2Auto!.messages[0]!.content)).toContain('User prefers TypeScript.');
    expect(t2Auto!.messages.slice(0, t1!.messages.length)).toEqual(t1!.messages);
    expect(t3User!.messages.slice(0, t1!.messages.length)).toEqual(t1!.messages);
    expect(server.kernel.inspectContext('main').promptCache?.rebuildReason).toBe('none');

    const runtimeEntriesBeforeUpdate = server.db.db
      .prepare("SELECT COUNT(*) AS cnt FROM transcript_entries WHERE agent_id = 'main' AND kind = 'runtime-context'")
      .get() as { cnt: number };
    expect(runtimeEntriesBeforeUpdate.cnt).toBe(0);

    // Turn 4: real user turn updates external_memory to memV2 -> runtimeContext updates normally
    currentPrefetch = memV2;
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Updated preference', clientNonce: 'ext-t4' });
    await server.kernel.drainAgent('main');

    const t4User = mockLlm.bodies[3]!;
    expect(t4User.messages[0]).toEqual(t1!.messages[0]);
    expect(JSON.stringify(t4User.messages.slice(t1!.messages.length))).toContain('User switched to Rust.');

    // Turn 5: another shared-prefix automation turn preserves the updated memV2 without removing it
    await server.kernel.runHiddenTurn('main', admin.id, 'Second automation check.', { role: 'automation' });
    await server.kernel.drainAgent('main');
    const t5Auto = mockLlm.bodies[4]!;
    const t5AutoDeltaText = JSON.stringify(t5Auto.messages.slice(t4User.messages.length));
    expect(t5AutoDeltaText).not.toContain('Removed runtime context section(s)');

    // Turn 6: real user turn with null prefetch updates runtimeContext normally (removes external_memory)
    currentPrefetch = null;
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'No memory needed', clientNonce: 'ext-t6' });
    await server.kernel.drainAgent('main');
    const t6User = mockLlm.bodies[5]!;
    expect(JSON.stringify(t6User.messages.slice(t4User.messages.length))).toContain('Removed runtime context section(s): external_memory');
  });

  it('does not inject external_memory on cold baselines or isolated automation turns', async () => {
    const mockLlm = await startMockOpenAiChatServer((_body, callIndex) => ({
      text: `Reply ${callIndex}`,
    }));
    cleanups.push(mockLlm.close);

    // Case A: Cold baseline (automation runs before any user turn)
    const coldHost = await makeHostWithMockLlm(mockLlm.url);
    await coldHost.server.kernel.runHiddenTurn('main', coldHost.admin.id, 'Cold start cron', { role: 'automation' });
    await coldHost.server.kernel.drainAgent('main');
    expect(mockLlm.bodies).toHaveLength(1);
    expect(String(mockLlm.bodies[0]!.messages[0]!.content)).not.toContain('<external-memory-data');

    // Case B: Isolated automation (custom automation prompt) does not inherit parent external_memory
    const isoHost = await makeHostWithMockLlm(mockLlm.url);
    vi.spyOn(isoHost.server.kernel.memoryManager, 'prefetchForTurn').mockResolvedValue(
      '<external-memory-data>\n- Secret parent memory\n</external-memory-data>',
    );
    isoHost.server.kernel.sendPrompt({ agentId: 'main', userId: isoHost.admin.id, prompt: 'Parent turn', clientNonce: 'iso-p1' });
    await isoHost.server.kernel.drainAgent('main');

    isoHost.server.kernel['prompts'].settingsStore.save('automation', {
      content: 'CUSTOM_ISOLATED_AUTOMATION_PROMPT',
    });
    const mainAgent = isoHost.server.db.getAgentRecord('main')!;
    expect(
      isoHost.history.canAutomationShareParentPrefix('main', mainAgent, { userId: isoHost.admin.id }),
    ).toBe(false);

    await isoHost.server.kernel.runHiddenTurn('main', isoHost.admin.id, 'Isolated cron', { role: 'automation' });
    await isoHost.server.kernel.drainAgent('main');

    const isolatedBody = mockLlm.bodies.at(-1)!;
    expect(String(isolatedBody.messages[0]!.content)).toContain('CUSTOM_ISOLATED_AUTOMATION_PROMPT');
    expect(JSON.stringify(isolatedBody.messages)).not.toContain('Secret parent memory');
  });
});

describe('Wave 22B: ConnectorsManager pinned fetch pass-through to McpTransport', () => {
  it('uses createPinnedFetch (not unpinned globalThis.fetch) when ConnectorsManager omits custom fetchImpl', async () => {
    const { db, memberId } = makeTempDb();
    const unpinnedSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected unpinned fetch'));
    const captured = mockHttpsRequestPinnedCapture((_url, _opts, rawBody) => {
      const rpc = JSON.parse(rawBody || '{}') as { id: string; method: string };
      if (rpc.method === 'initialize') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-mgr-pin-1' },
          body: JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-06-18' } }),
        };
      }
      return {
        status: 200,
        body: JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { ok: true, via: 'pinned-mgr' } }),
      };
    });

    const manager = new ConnectorsManager(db, {
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    cleanups.push(() => manager.stdioPool.shutdownAll());

    manager.installConnector({
      id: 'mgr-pinned-mcp',
      name: 'Manager Pinned MCP',
      kind: 'mcp-http',
      url: 'https://mgr-pinned.example.test/mcp',
      ownerUserId: memberId,
    });

    const res = await manager.executeTool('mgr-pinned-mcp', 'ping', {});
    expect(res.isError).toBeFalsy();
    expect(res.output).toEqual({ ok: true, via: 'pinned-mgr' });
    expect(unpinnedSpy).not.toHaveBeenCalled();
    expect(captured).toHaveLength(2);
    expect(captured.every((c) => c.pinnedAddresses[0]?.address === '93.184.216.34')).toBe(true);
  });

  it('still respects post-construction (manager as any).fetchImpl overrides', async () => {
    const { db } = makeTempDb();
    const manager = new ConnectorsManager(db, {
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    cleanups.push(() => manager.stdioPool.shutdownAll());

    const calls: string[] = [];
    (manager as unknown as { fetchImpl: FetchLike }).fetchImpl = async (input) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 'override', result: { ok: true, custom: true } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    manager.installConnector({
      id: 'mgr-override-mcp',
      name: 'Manager Override MCP',
      kind: 'mcp-http',
      url: 'https://mgr-override.example.test/mcp',
    });

    const res = await manager.executeTool('mgr-override-mcp', 'ping', {});
    expect(res.isError).toBeFalsy();
    expect(res.output).toEqual({ ok: true, custom: true });
    expect(calls).toEqual(['https://mgr-override.example.test/mcp', 'https://mgr-override.example.test/mcp']);
  });
});
