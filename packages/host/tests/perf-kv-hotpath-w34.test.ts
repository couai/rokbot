import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatHistory } from '../src/kernel/chat-history.js';
import type { SentPrefixState } from '../src/kernel/context-planner.js';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { TurnAttachments } from '../src/kernel/turn-attachments.js';
import { createStepTools } from '../src/kernel/turn-step-tools.js';
import { AttachmentService } from '../src/server/attachments.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function startMockOpenAiChatServer(
  handler: (body: { messages: Array<{ role: string; content: unknown }> }, callIndex: number) => {
    text?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  },
) {
  const bodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(ch as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages: Array<{ role: string; content: unknown }>;
      };
      const idx = bodies.length;
      bodies.push(body);
      const out = handler(body, idx);

      res.writeHead(200, { 'content-type': 'text/event-stream' });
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
            prompt_tokens: 12_000,
            completion_tokens: 10,
            prompt_tokens_details: { cached_tokens: 10_000 },
          },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise<{
    url: string;
    bodies: Array<{ messages: Array<{ role: string; content: unknown }> }>;
    close: () => Promise<void>;
  }>((resolve) => {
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

async function makeServer(baseUrl?: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w34-perf-'));
  const wsDir = path.join(dir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  const server: HostServer = createHostServer({
    dataDir: dir,
    port: 0,
    host: '127.0.0.1',
    forceDemoLlm: !baseUrl,
    boxMode: 'host',
    hostBoxWorkspaceDir: wsDir,
  });
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  server.db.saveMemoryConfig({ enabled: false, preCompactionFlush: false, autoDreamEnabled: false });
  if (baseUrl) {
    server.db.saveModelConfig({
      version: 1,
      providers: [
        { id: 'mock', name: 'Mock', apiFormat: 'openai', baseUrl, apiKey: 'sk-test' },
      ],
      profiles: [
        {
          id: 'prof',
          name: 'Primary',
          providerId: 'mock',
          model: 'mock-model',
          contextMode: 'auto',
          contextWindowTokens: 128_000,
        },
      ],
      defaultRoute: { profileId: 'prof', effort: 'default', fallbacks: [] },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    });
    server.router.reloadFromDb();
  }
  await server.start(false);
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const history = (server.kernel as unknown as { history: ChatHistory }).history;
  return { server, admin, dir, wsDir, history };
}

describe('Wave 34: KV-cache & hot-path regressions', () => {
  it('buildWarmCompactionPrefix preserves external_memory on cold fallback and reuses cached.tools + baseToolCount on warm hit', async () => {
    const mock = await startMockOpenAiChatServer((_body, callIndex) => {
      if (callIndex === 0) {
        return { toolCalls: [{ id: 'tc-search-1', name: 'ToolSearch', arguments: { names: ['ListPlugins'] } }] };
      }
      return { text: `Done ${callIndex}` };
    });
    cleanups.push(mock.close);

    const { server, admin, history } = await makeServer(mock.url);
    const bot = server.db.getAgentRecord('main')!;
    const extMem = '<external-memory-data>\n- User works in TypeScript.\n</external-memory-data>';
    vi.spyOn(server.kernel.memoryManager, 'prefetchForTurn').mockResolvedValue(extMem);

    // Run a live turn that activates ListPlugins via ToolSearch and pins baseline with external_memory
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Load plugins tool', clientNonce: 'w34-warm-1' });
    await server.kernel.drainAgent('main');

    const baselineBefore = server.db.getPromptBaseline('main:main:parent:chat')!;
    expect(baselineBefore).toBeTruthy();
    expect(baselineBefore.lastRuntimeSectionsJson).toContain('User works in TypeScript.');

    // 1. Warm hit: SentPrefixState is populated; buildWarmCompactionPrefix reuses cached.tools + baseToolCount without rebuilding
    const getToolsSpy = vi.spyOn((history as unknown as { deps: { tools: { getToolsForAgent: (...a: unknown[]) => unknown } } }).deps.tools, 'getToolsForAgent');
    const cachedSent = (server.kernel as unknown as { getSentPrefixState: (k: string) => SentPrefixState | null }).getSentPrefixState('main:main:chat')!;
    expect(cachedSent).toBeTruthy();
    expect(cachedSent.tools!.some((t) => t.name === 'ListPlugins')).toBe(true);
    expect(typeof cachedSent.baseToolCount).toBe('number');
    expect(cachedSent.baseToolCount!).toBeLessThan(cachedSent.tools!.length);

    const warmHit = history.buildWarmCompactionPrefix('main');
    expect(warmHit).toBeDefined();
    expect(warmHit!.tools).toBe(cachedSent.tools);
    expect(warmHit!.baseToolCount).toBe(cachedSent.baseToolCount);
    expect(getToolsSpy).not.toHaveBeenCalled();

    // 2. Cold fallback: clear in-memory SentPrefixState (e.g. host restart/LRU eviction) while prompt_baselines still holds external_memory
    (server.kernel as unknown as { sentPrefixStates: Map<string, SentPrefixState> }).sentPrefixStates.clear();
    const warmCold = history.buildWarmCompactionPrefix('main');
    expect(warmCold).toBeDefined();
    expect(
      warmCold!.messages.some(
        (m) => m.role === 'system' && String(m.content).includes('User works in TypeScript.'),
      ),
    ).toBe(true);
    expect(typeof warmCold!.baseToolCount).toBe('number');
    expect(warmCold!.baseToolCount).toBeGreaterThan(0);

    // Cold fallback must NOT mutate prompt_baselines or append bogus external_memory removal rows
    const baselineAfter = server.db.getPromptBaseline('main:main:parent:chat')!;
    expect(baselineAfter.lastRuntimeDigest).toBe(baselineBefore.lastRuntimeDigest);
    expect(baselineAfter.lastRuntimeSectionsJson).toBe(baselineBefore.lastRuntimeSectionsJson);
    const rctxRows = server.db.db
      .prepare("SELECT payload_json FROM transcript_entries WHERE agent_id = 'main' AND kind = 'runtime-context'")
      .all() as Array<{ payload_json: string }>;
    expect(rctxRows.some((r) => r.payload_json.includes('external_memory'))).toBe(false);
  });

  it('persists post-compaction snapshotReminder once so Turn N+1 does NOT repeat it (warm or cold)', async () => {
    const mock = await startMockOpenAiChatServer((_body, callIndex) => ({
      text: `Reply ${callIndex}`,
    }));
    cleanups.push(mock.close);

    const { server, admin, history } = await makeServer(mock.url);
    const bot = server.db.getAgentRecord('main')!;
    server.db.mutateAgentTask('main', { op: 'create', key: 't-base', title: 'Initial baseline task', status: 'pending' });

    // Turn 1: pins baseline
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Turn 1', clientNonce: 'w34-snap-1' });
    await server.kernel.drainAgent('main');

    // Turn 2: mutates task -> lastRuntimeDigest !== initialRuntimeDigest
    server.db.mutateAgentTask('main', { op: 'create', key: 't-added', title: 'Post-baseline task delta', status: 'in_progress' });
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Turn 2', clientNonce: 'w34-snap-2' });
    await server.kernel.drainAgent('main');

    // Compact past Turn 2's runtime-context entry
    const maxSeqRow = server.db.db
      .prepare('SELECT MAX(seq) AS maxSeq FROM transcript_entries WHERE agent_id = ?')
      .get('main') as { maxSeq: number };
    server.db.appendTranscriptEntry('main', {
      kind: 'context-compaction',
      id: 'cmp-w34-snap',
      summary: 'Summary of turns 1-2.',
      compactedThroughSeq: maxSeqRow.maxSeq,
      timestampMs: Date.now() - 10,
    } as unknown as TolerantTranscriptEntry);

    // Turn 3 (Turn N): emits snapshotReminder once and persists it anchored to Turn 3 user message
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Turn 3 question', clientNonce: 'w34-snap-3' });
    await server.kernel.drainAgent('main');

    // Turn 4 (Turn N+1): must NOT repeat snapshotReminder before Turn 4 prompt
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Turn 4 follow-up', clientNonce: 'w34-snap-4' });
    await server.kernel.drainAgent('main');

    expect(mock.bodies).toHaveLength(4);
    const turn3Body = mock.bodies[2]!;
    const turn4Body = mock.bodies[3]!;
    const countSnapshotMsgs = (msgs: Array<{ role: string; content: unknown }>) =>
      msgs.filter((m) => m.role === 'user' && String(m.content).includes('Post-baseline task delta')).length;
    expect(countSnapshotMsgs(turn3Body.messages)).toBe(1);
    expect(countSnapshotMsgs(turn4Body.messages)).toBe(1);
    expect(String(turn4Body.messages.at(-2)?.content ?? '')).not.toContain('Post-baseline task delta');
    expect(server.kernel.inspectContext('main').promptCache?.rebuildReason).toBe('none');

    // Cold buildChatHistory on Turn 5 (after SentPrefixState eviction) must ALSO keep exactly 1 persisted snapshot reminder
    (server.kernel as unknown as { sentPrefixStates: Map<string, SentPrefixState> }).sentPrefixStates.clear();
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'u-5-cold',
      role: 'user',
      content: 'Turn 5 after restart',
      timestampMs: Date.now(),
    });
    const turn5Msgs: ChatMessage[] = history.buildChatHistory('main', bot, {
      role: 'parent',
      userId: admin.id,
      includeUserTimestamps: true,
      pinSystemBaseline: true,
    });
    expect(countSnapshotMsgs(turn5Msgs)).toBe(1);
    expect(String(turn5Msgs.at(-2)?.content ?? '')).not.toContain('Post-baseline task delta');
  });

  it('TurnStepTools skips defaultReplyTo() for box_read_file and resolves it only for user-delivery tools', async () => {
    const defaultReplyTo = vi.fn(() => 'msg-user-1');
    const execute = vi.fn(async () => ({ output: { ok: true }, isError: false }));
    const stepTools = createStepTools(
      {
        isReadOnlyTool: () => true,
        checkAutoReview: () => ({ required: false, blocked: false, approvalType: '', actionSignature: '' }),
        execute,
      } as never,
      {
        speaker: { id: 'main' } as never,
        userId: 'u-1',
        convId: 'main',
        requestId: 'req-1',
        offeredTools: [],
        modelSupportsVision: false,
        offeredToolNames: new Set(['box_read_file', 'box_exec', 'SendToUser', 'SendVoiceNote']),
        stepSignal: new AbortController().signal,
        defaultReplyTo,
      },
    );

    await stepTools.executeApproved(
      { id: 'tc-1', name: 'box_read_file', arguments: { path: 'a.txt' } },
      new AbortController().signal,
    );
    await stepTools.executeApproved(
      { id: 'tc-2', name: 'box_exec', arguments: { command: 'ls' } },
      new AbortController().signal,
    );
    expect(defaultReplyTo).not.toHaveBeenCalled();
    expect(execute.mock.calls[0]![4]).not.toHaveProperty('defaultReplyTo');
    expect(execute.mock.calls[1]![4]).not.toHaveProperty('defaultReplyTo');

    await stepTools.executeApproved(
      { id: 'tc-3', name: 'SendToUser', arguments: { content: 'hi' } },
      new AbortController().signal,
    );
    expect(defaultReplyTo).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[2]![4]).toMatchObject({ defaultReplyTo: 'msg-user-1' });
  });

  it('runBotLoop shares preloadedTranscriptWindow with buildChatHistory so 1,200-row transcript is parsed once', async () => {
    const { server, admin, history } = await makeServer();
    // Hydrate activated tools on an initial warm-up turn so Turn 2 measures only transcript window loading
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Warm up', clientNonce: 'w34-win-0' });
    await server.kernel.drainAgent('main');

    const getAfterSeqSpy = vi.spyOn(server.db, 'getActiveTranscriptAfterSeq');
    const origBuild = history.buildChatHistory.bind(history);
    let callsBeforeBuild = -1;
    let callsAfterBuild = -1;
    let passedPreloadedWindow = false;
    vi.spyOn(history, 'buildChatHistory').mockImplementation((convId, speaker, opts) => {
      passedPreloadedWindow = Boolean(opts?.preloadedTranscriptWindow);
      callsBeforeBuild = getAfterSeqSpy.mock.calls.length;
      const res = origBuild(convId, speaker, opts);
      callsAfterBuild = getAfterSeqSpy.mock.calls.length;
      return res;
    });

    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Check window reuse', clientNonce: 'w34-win-1' });
    await server.kernel.drainAgent('main');

    expect(passedPreloadedWindow).toBe(true);
    // Once in runBotLoop prewarmTranscriptPromise, reused by buildChatHistory (0 duplicate query!)
    expect(callsBeforeBuild).toBe(1);
    expect(callsAfterBuild).toBe(1);
    expect(getAfterSeqSpy).toHaveBeenCalledTimes(1);
  });

  it('TurnAttachments.resolveAttachmentMetaCachedAsync hits cache via fs.promises.stat and invalidates on modify/delete', async () => {
    const { server } = await makeServer();
    const attachments = new AttachmentService(server.db);
    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    const filePath = path.join(attDir, 'cached-note.txt');
    fs.writeFileSync(filePath, 'initial content');

    const resolveSpy = vi.spyOn(attachments, 'resolveAttachmentFileAsync');
    const ta = new TurnAttachments({
      db: server.db,
      boxManager: server.boxManager,
      attachments,
    });

    const entries: TolerantTranscriptEntry[] = [
      {
        kind: 'user-attachment',
        id: 'att-1',
        file_path: filePath,
        file_name: 'cached-note.txt',
        mimeType: 'text/plain',
        timestampMs: Date.now(),
      } as unknown as TolerantTranscriptEntry,
    ];

    await ta.prewarmTranscriptAttachments('main', entries);
    expect(resolveSpy).toHaveBeenCalledTimes(1);

    // Second prewarm with unchanged file on disk: verified via fs.promises.stat, zero resolveAttachmentFileAsync call
    await ta.prewarmTranscriptAttachments('main', entries);
    expect(resolveSpy).toHaveBeenCalledTimes(1);

    // Modify file -> stat mismatch -> invalidates cache and re-resolves
    fs.writeFileSync(filePath, 'updated longer content');
    await ta.prewarmTranscriptAttachments('main', entries);
    expect(resolveSpy).toHaveBeenCalledTimes(2);

    // Delete file -> stat fails -> invalidates cache and does not serve stale metadata
    fs.unlinkSync(filePath);
    await ta.prewarmTranscriptAttachments('main', entries);
    expect(resolveSpy).toHaveBeenCalledTimes(3);
  });
});
