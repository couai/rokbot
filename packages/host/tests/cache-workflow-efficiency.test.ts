import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyAutoReviewAction, type AutoReviewCacheEntry } from '../src/kernel/auto-review.js';
import {
  CORE_ALWAYS_ON_TOOLS,
  FRONTDESK_ON_DEMAND_TOOLS,
  FRONTDESK_SLIM_TOOLS,
  IdleCompactionScheduler,
  SPILL_ON_DEMAND_TOOLS,
  ToolSpillStore,
} from '../src/kernel/engine/index.js';
import { PromptAssembler } from '../src/kernel/prompt-assembler.js';
import { createAnthropicProvider } from '../src/kernel/providers/anthropic.js';
import { createOpenAiChatProvider } from '../src/kernel/providers/openai-chat.js';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { capToolResultContent } from '../src/kernel/tool-results.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const mockServers: Array<{ close: () => Promise<void> }> = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.ROKBOT_WORKER_WAKEUP_COALESCE_MS;
  delete process.env.ROKBOT_IMAGE_OPTIMIZE;
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(mockServers.splice(0).map((m) => m.close()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createTempServer(prefix: string, forceDemoLlm = true) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  const bot = server.db.listAllAgentRecords()[0]!;
  return { server, admin, bot, dataDir };
}

function makeSseResponse(chunks: string[], status = 200): Response {
  const body = new ReadableStream({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(new TextEncoder().encode(c));
      }
      controller.close();
    },
  });
  return new Response(body, {
    status,
    headers: { 'Content-Type': status === 200 ? 'text/event-stream' : 'application/json' },
  });
}

describe('Cache, workflow & efficiency optimizations', () => {
  it('#1 keeps workingState out of role:system after compaction so system prefix stays byte-identical', () => {
    const { server, admin, bot } = createTempServer('rokbot-cache-ws-');
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'compaction',
      id: 'cmp-1',
      summary: 'Earlier summary text.',
      compactedThroughSeq: 1,
      timestampMs: Date.now() - 1000,
    } as never);
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'message',
      id: 'u-after-cmp',
      role: 'user',
      content: 'Continue',
      isStreaming: false,
      timestampMs: Date.now(),
    });

    const build = () =>
      (
        server.kernel as unknown as {
          buildChatHistory: (
            id: string,
            speaker: typeof bot,
            opts: Record<string, unknown>,
          ) => Array<{ role: string; content: string }>;
        }
      ).buildChatHistory(bot.id, bot, { role: 'parent', userId: admin.id, pinSystemBaseline: true });

    const h0 = build();
    const sys0 = h0.filter((m) => m.role === 'system').map((m) => m.content).join('\n');

    server.kernel.workingState.recordTouchedFile(bot.id, '/workspace/a.ts');
    const h1 = build();
    const sys1 = h1.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    expect(sys1).not.toContain('/workspace/a.ts');
    expect(sys1).toBe(sys0);

    server.kernel.workingState.recordTouchedFile(bot.id, '/workspace/b.ts');
    const h2 = build();
    const sys2 = h2.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    expect(sys2).not.toContain('/workspace/b.ts');
    expect(sys2).toBe(sys0);
  });

  it('#2 keeps ReadSpilledOutput always-on and #3 ToolSpillStore.save is content-addressed & idempotent', () => {
    expect(CORE_ALWAYS_ON_TOOLS.has('ReadSpilledOutput')).toBe(true);
    expect(SPILL_ON_DEMAND_TOOLS.size).toBe(0);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-spill-idemp-'));
    tmpDirs.push(dir);
    const store = new ToolSpillStore(dir);
    const writeSpy = vi.spyOn(fs, 'writeFileSync');

    const r1 = store.save('bot-1', 'box_exec', 'identical-long-output-line\n'.repeat(200));
    const r2 = store.save('bot-1', 'box_exec', 'identical-long-output-line\n'.repeat(200));
    const r3 = store.save('bot-1', 'box_exec', 'different-output-line\n'.repeat(200));

    expect(r1.spillId).toBe(r2.spillId);
    expect(r1.path).toBe(r2.path);
    expect(r3.spillId).not.toBe(r1.spillId);
    expect(writeSpy).toHaveBeenCalledTimes(2);
  });

  it.each(['box_exec', 'await_shell'])('keeps a compact %s preview and retrieves omitted lines by spill ID', (toolName) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-command-preview-'));
    tmpDirs.push(dir);
    const spillStore = new ToolSpillStore(dir);
    const log = 'event 📦\n'.repeat(3_000);
    const raw = { exitCode: 1, stdout: `start\n${log}diagnostic=42\n${log}`, stderr: 'build failed' };
    const preview = capToolResultContent(raw, { agentId: 'bot', spillStore, toolName });
    expect(preview.length).toBeLessThan(2_400);
    expect(preview).toBe(Buffer.from(preview).toString('utf8'));
    expect(preview).toContain('{"exitCode":1}\nstdout:\nstart');
    expect(preview).toMatch(/stderr:\nbuild failed$/);
    expect(preview).not.toContain('diagnostic=42');
    expect(preview).toContain('ReadSpilledOutput');
    const id = /spillId="(sp-[a-f0-9]+)"/.exec(preview)?.[1];
    expect(id).toBeDefined();
    expect(spillStore.read('bot', id!, { grep: '^diagnostic=' })).toMatchObject({
      ok: true, matchCount: 1, content: '3004: diagnostic=42',
    });
  });

  it('#4 keeps PromptAssembler.staticDigest unchanged when syncedAttachments change', () => {
    const { server, admin, bot } = createTempServer('rokbot-static-att-');
    const assembler = new PromptAssembler(server.db);
    const baseParams = {
      role: 'parent' as const,
      speaker: bot,
      conversation: bot,
      userId: admin.id,
      boxMode: 'local' as const,
      boxAvailable: true,
    };

    const a1 = assembler.assemble({ ...baseParams, syncedAttachments: [] });
    const a2 = assembler.assemble({
      ...baseParams,
      syncedAttachments: [{ name: 'doc.pdf', hostPath: '/tmp/doc.pdf', boxPath: '/workspace/doc.pdf' }],
    });
    expect(a2.staticDigest).toBe(a1.staticDigest);
    expect(a2.runtimeContext.sections.some((s) => s.key === 'synced_attachments')).toBe(true);
    expect(a2.runtimeContext.digest).not.toBe(a1.runtimeContext.digest);
  });

  it('#5 skips <system-reminder> blocks when placing Anthropic cache_control breakpoints', async () => {
    let sentBody: Record<string, unknown> | null = null;
    const mockFetch: FetchLike = async (_url, init) => {
      sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return makeSseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]);
    };
    const provider = createAnthropicProvider(
      { id: 'anth', name: 'Anthropic', apiFormat: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'k' },
      mockFetch,
    );
    const events: unknown[] = [];
    for await (const ev of provider.stream({
      model: 'claude-sonnet-4-5',
      promptCache: true,
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'first stable user msg' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: '<system-reminder>transient lane hint</system-reminder>' },
      ],
    })) {
      events.push(ev);
    }
    const mapped = (sentBody!.messages ?? []) as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    const reminderMsg = mapped.find((m) =>
      m.content?.some((b) => typeof b.text === 'string' && b.text.includes('<system-reminder>')),
    );
    expect(reminderMsg?.content.every((b) => !('cache_control' in b))).toBe(true);
    const lastStableMsg = mapped.find((m) =>
      m.content?.some((b) => b.text === 'ok'),
    );
    expect(lastStableMsg?.content.some((b) => 'cache_control' in b)).toBe(true);
  });

  it('#6 injects OpenRouter cache_control in openai-chat with 400 fallback and respects TTL in IdleCompactionScheduler', async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    let attempt = 0;
    const mockFetch: FetchLike = async (_url, init) => {
      attempt += 1;
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      seenBodies.push(parsed);
      if (attempt === 1) {
        return makeSseResponse(
          [JSON.stringify({ error: { message: 'Unsupported parameter: cache_control', param: 'cache_control' } })],
          400,
        );
      }
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    };
    const provider = createOpenAiChatProvider(
      {
        id: 'or',
        name: 'OpenRouter',
        apiFormat: 'openai',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'sk-or',
      },
      mockFetch,
    );
    for await (const _ev of provider.stream({
      model: 'anthropic/claude-sonnet-4',
      promptCache: true,
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hello world' },
      ],
    })) {
      // drain
    }
    expect(seenBodies).toHaveLength(2);
    const firstSys = (seenBodies[0]!.messages as Array<{ role: string; content: unknown }>)[0]!;
    expect(Array.isArray(firstSys.content)).toBe(true);
    expect(JSON.stringify(firstSys.content)).toContain('cache_control');
    const secondSys = (seenBodies[1]!.messages as Array<{ role: string; content: unknown }>)[0]!;
    expect(typeof secondSys.content).toBe('string');

    // IdleCompactionScheduler TTL awareness: waits for getMinIdleMs at 55%, still compacts at capPercent (90%)
    const sched = new IdleCompactionScheduler(
      {
        isRunning: () => false,
        getContextWindowTokens: () => 10_000,
        getMinIdleMs: () => 60 * 60_000,
        compactAgent: async () => true,
      },
      { idleMs: 5 * 60_000, minGrowthTokens: 1_000, capPercent: 90, failureCooldownMs: 60_000 },
    );
    const t0 = 1_000_000;
    sched.markActivity('a1', 6_000, t0);
    expect(sched.shouldCompactAgent('a1', { now: t0 + 10 * 60_000 })).toBe(false);
    expect(sched.shouldCompactAgent('a1', { now: t0 + 61 * 60_000 })).toBe(true);

    sched.markActivity('a2', 9_200, t0);
    expect(sched.shouldCompactAgent('a2', { now: t0 + 6 * 60_000 })).toBe(true);
  });

  it('#7 caches repeated auto-review allow decisions without bypassing high-risk shell guardrails', async () => {
    const { server, admin, bot } = createTempServer('rokbot-ar-cache-', false);
    let llmCalls = 0;
    const mockSrv = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions') {
        for await (const _ of req) {
          // drain
        }
        llmCalls += 1;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const json = JSON.stringify({
          decision: 'ALLOW',
          reason: 'Safe read-only command',
          blocked_effect: 'none',
          outbound_authorization: 'not_outbound',
        });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: json }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => mockSrv.listen(0, '127.0.0.1', () => r()));
    mockServers.push({ close: () => new Promise<void>((r) => mockSrv.close(() => r())) });
    const port = (mockSrv.address() as { port: number }).port;

    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p', name: 'Mock', apiFormat: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k' }],
        profiles: [{ id: 'prof', name: 'M', providerId: 'p', model: 'm' }],
        defaultRoute: { profileId: 'prof', effort: 'default', fallbacks: [] },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
    server.db.setHostSettings(admin.id, 'admin', {
      autoReviewInstructions: {
        isEnabled: true,
        allowInstructions: ['Allow ls and pwd commands'],
        blockInstructions: [],
      },
    });
    const cache = new Map<string, AutoReviewCacheEntry>();
    const r1 = await classifyAutoReviewAction({
      db: server.db,
      router: server.router,
      agentId: bot.id,
      userId: admin.id,
      toolName: 'box_exec',
      args: { command: 'ls -la' },
      cache,
    });
    const r2 = await classifyAutoReviewAction({
      db: server.db,
      router: server.router,
      agentId: bot.id,
      userId: admin.id,
      toolName: 'box_exec',
      args: { command: 'ls -la' },
      cache,
    });
    expect(r1.decision).toBe('allow');
    expect(r2.decision).toBe('allow');
    expect(llmCalls).toBe(1);

    // High-risk command MUST NEVER be bypassed
    const hiRisk = await classifyAutoReviewAction({
      db: server.db,
      router: server.router,
      agentId: bot.id,
      userId: admin.id,
      toolName: 'box_exec',
      args: { command: 'rm -rf /tmp/foo' },
      cache,
    });
    expect(hiRisk.decision).toBe('ask');
    expect(hiRisk.source).toBe('heuristic');
  });

  it('#8 coalesces concurrent sibling worker completions into a single wakeup turn', async () => {
    process.env.ROKBOT_WORKER_WAKEUP_COALESCE_MS = '80';
    const { server, bot } = createTempServer('rokbot-wake-coalesce-');
    const wakePrompts: string[] = [];
    vi.spyOn(server.kernel, 'runHiddenTurn').mockImplementation(async (_a, _u, prompt) => {
      wakePrompts.push(prompt);
    });

    const w1 = server.kernel.subagents.registerAndRun(
      { parentAgentId: bot.id, conversationAgentId: bot.id, subagentType: 'generalPurpose', prompt: 'Task A', background: true },
      async () => {
        await new Promise((r) => setTimeout(r, 20));
        return { ok: true, result: 'Done A' };
      },
    );
    const w2 = server.kernel.subagents.registerAndRun(
      { parentAgentId: bot.id, conversationAgentId: bot.id, subagentType: 'generalPurpose', prompt: 'Task B', background: true },
      async () => {
        await new Promise((r) => setTimeout(r, 40));
        return { ok: true, result: 'Done B' };
      },
    );

    await Promise.all([w1.promise, w2.promise]);
    await new Promise((r) => setTimeout(r, 150));

    expect(wakePrompts).toHaveLength(1);
    expect(wakePrompts[0]).toContain('2 background tasks just completed');
    expect(wakePrompts[0]).toContain('Done A');
    expect(wakePrompts[0]).toContain('Done B');
  });

  it('#10 skips re-uploading unchanged attachments in syncTurnAttachmentsToBox', async () => {
    const { server, bot } = createTempServer('rokbot-sync-dedupe-');
    const attDir = path.join(server.db.agentsDir, bot.id, 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    const filePath = path.join(attDir, 'report.txt');
    fs.writeFileSync(filePath, 'hello attachment content');

    const writeChunk = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(server.boxManager, 'getClientForAgent').mockReturnValue({ writeFileChunk: writeChunk } as never);

    const syncFn = (
      server.kernel as unknown as {
        syncTurnAttachmentsToBox: (id: string, tail: Array<Record<string, unknown>>) => Promise<Array<{ boxPath: string }>>;
      }
    ).syncTurnAttachmentsToBox.bind(server.kernel);
    const tail = [{ kind: 'user-attachment', id: 'att-1', file_path: filePath, file_name: 'report.txt' }];

    const s1 = await syncFn(bot.id, tail);
    expect(s1).toHaveLength(1);
    expect(writeChunk).toHaveBeenCalledTimes(1);

    // Unchanged file skips upload
    const s2 = await syncFn(bot.id, tail);
    expect(s2).toHaveLength(1);
    expect(s2[0]!.boxPath).toBe(s1[0]!.boxPath);
    expect(writeChunk).toHaveBeenCalledTimes(1);

    // Modified file re-uploads
    fs.writeFileSync(filePath, 'hello attachment content updated!');
    const s3 = await syncFn(bot.id, tail);
    expect(s3).toHaveLength(1);
    expect(writeChunk).toHaveBeenCalledTimes(2);
  });

  it('#12 skips reading and base64-encoding aged-out historical images during buildChatHistory', () => {
    const { server, admin, bot } = createTempServer('rokbot-skip-aged-img-');
    const attDir = path.join(server.db.agentsDir, bot.id, 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const oldImg = path.join(attDir, 'old.png');
    fs.writeFileSync(oldImg, tinyPng);

    server.db.appendTranscriptEntry(bot.id, {
      kind: 'user-attachment',
      id: 'att-old',
      file_path: oldImg,
      file_name: 'old.png',
      batchId: 'b-old',
      timestampMs: Date.now() - 10_000,
    });
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'message',
      id: 'u-old',
      role: 'user',
      content: 'Old pic',
      batchId: 'b-old',
      isStreaming: false,
      timestampMs: Date.now() - 9_999,
    });

    // Push 5 newer attachment-bearing user turns so `old.png` ages outside both last-4 windows
    for (let i = 1; i <= 5; i++) {
      const p = path.join(attDir, `new-${i}.png`);
      fs.writeFileSync(p, tinyPng);
      server.db.appendTranscriptEntry(bot.id, {
        kind: 'user-attachment',
        id: `att-new-${i}`,
        file_path: p,
        file_name: `new-${i}.png`,
        batchId: `b-new-${i}`,
        timestampMs: Date.now() - (6 - i) * 1000,
      });
      server.db.appendTranscriptEntry(bot.id, {
        kind: 'message',
        id: `u-new-${i}`,
        role: 'user',
        content: `New pic ${i}`,
        batchId: `b-new-${i}`,
        isStreaming: false,
        timestampMs: Date.now() - (6 - i) * 1000 + 1,
      });
    }

    const readSpy = vi.spyOn(
      (server.kernel as unknown as { attachments: { readImageDataUrl: (p: string, b?: boolean) => { dataUrl: string } } })
        .attachments,
      'readImageDataUrl',
    );
    const msgs = (
      server.kernel as unknown as {
        buildChatHistory: (
          id: string,
          speaker: typeof bot,
          opts: Record<string, unknown>,
        ) => Array<{ role: string; content: string; images?: unknown[] }>;
      }
    ).buildChatHistory(bot.id, bot, { role: 'parent', userId: admin.id });

    const oldMsg = msgs.find((m) => m.role === 'user' && m.content.includes('Old pic'));
    expect(oldMsg?.content).toContain('Earlier image omitted');
    expect(oldMsg?.images).toBeUndefined();
    expect(readSpy.mock.calls.some(([p]) => String(p).endsWith('old.png'))).toBe(false);
    expect(readSpy.mock.calls.some(([p]) => String(p).endsWith('new-5.png'))).toBe(true);
  });

  it('#13 trims low-frequency admin tools out of FRONTDESK_SLIM_TOOLS into FRONTDESK_ON_DEMAND_TOOLS', () => {
    expect(FRONTDESK_SLIM_TOOLS.size).toBeLessThanOrEqual(53);
    expect(FRONTDESK_SLIM_TOOLS.has('message_agent')).toBe(true);
    expect(FRONTDESK_SLIM_TOOLS.has('ManageMemory')).toBe(true);
    expect(FRONTDESK_ON_DEMAND_TOOLS.has('DeleteAgent')).toBe(true);
    expect(FRONTDESK_ON_DEMAND_TOOLS.has('ManagePlugin')).toBe(true);
    expect(FRONTDESK_ON_DEMAND_TOOLS.has('canvas_delete')).toBe(true);
  });
});
