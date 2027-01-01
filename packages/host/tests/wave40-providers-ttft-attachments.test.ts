import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoxManager } from '../src/box/client.js';
import { EventBus } from '../src/events/bus.js';
import { runBotLoop } from '../src/kernel/bot-loop.js';
import { planContext } from '../src/kernel/context-planner.js';
import {
  ContextCacheTracker,
  TurnSteerController,
  TurnStateHandle,
  TurnVerificationTracker,
} from '../src/kernel/engine/index.js';
import { createAnthropicProvider } from '../src/kernel/providers/anthropic.js';
import { createOpenAiChatProvider } from '../src/kernel/providers/openai-chat.js';
import { createOpenAiResponsesProvider } from '../src/kernel/providers/openai-responses.js';
import { ProviderError, type ChatMessage, type FetchLike, type LlmProvider, type StreamEvent } from '../src/kernel/providers/types.js';
import { ModelRouter, type ResolvedCandidate } from '../src/kernel/router.js';
import { streamWithFallback } from '../src/kernel/router/stream.js';
import { ToolResultPublisher } from '../src/kernel/tool-results.js';
import { TurnAttachments } from '../src/kernel/turn-attachments.js';
import { TurnDelivery } from '../src/kernel/turn-delivery.js';
import { TurnLifecycle } from '../src/kernel/turn-lifecycle.js';
import { createTurnRetries } from '../src/kernel/turn-retry.js';
import { createStepStream } from '../src/kernel/turn-stream.js';
import { createConversationsModule } from '../src/mcp/tools/conversations.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { AttachmentService, resolveScaledImageThumbnail } from '../src/server/attachments.js';
import { HostDatabase, type AgentRecord } from '../src/storage/db.js';
import {
  extractDocumentText,
  extractDocxText,
  extractPdfText,
  extractXlsxText,
  MAX_DOC_EXTRACT_BYTES,
} from '../src/util/doc-extract.js';
import { HttpError } from '../src/util/http.js';
import { buildZipBuffer } from '../src/util/zip.js';

const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function makeTempDb(agentId = 'main') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w40-'));
  const db = new HostDatabase(dir);
  const now = Date.now();
  db.insertUser({
    id: 'u1',
    username: 'admin',
    displayName: 'Admin',
    role: 'admin',
    passwordHash: 'hash',
    avatarDataUrl: null,
    createdAtMs: now,
    updatedAtMs: now,
  });
  const agent: AgentRecord = {
    id: agentId,
    ownerUserId: 'u1',
    name: 'Main',
    title: '',
    description: '',
    instructions: '',
    role: 'assistant',
    avatarPath: null,
    avatarVersion: 1,
    avatarShape: 'circle',
    avatarColor: '#3B82F6',
    avatarStyle: 'orb',
    isActive: true,
    isRunning: false,
    isComposingMessage: false,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAtMs: now,
    lastActivityAtMs: now,
    awaitingUserResponse: null,
    activeProgress: null,
    notificationsEnabled: true,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: false,
    voice: {},
    createdAtMs: now,
    updatedAtMs: now,
  };
  db.insertAgent(agent);
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db, agent };
}

async function makeServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w40-srv-'));
  const server: HostServer = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  await server.start(false);
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, server, admin };
}

describe('Wave 40B P0/P1 regressions: providers, TTFT, doc-extract & attachments', () => {
  it('[P0 #1] does not treat done:error as emittedVisibleOutput and discards speculative tools on error/length', async () => {
    const { db, agent } = makeTempDb('p0-speculative');
    const bus = new EventBus();
    const turns = new TurnLifecycle();

    let attempts = 0;
    const provider1: LlmProvider = {
      id: 'p1',
      apiFormat: 'openai',
      async *stream() {
        attempts += 1;
        yield {
          type: 'tool-call',
          call: { id: 'tc-err-1', name: 'box_exec', arguments: { command: 'rm -rf /tmp/x' } },
        };
        if (attempts === 1) {
          yield { type: 'done', stopReason: 'error' };
          throw new ProviderError('stream error after content_filter', 503, true, 'p1');
        }
        yield { type: 'text', delta: 'Recovered cleanly.' };
        yield { type: 'done', stopReason: 'stop' };
      },
    };
    const cand1: ResolvedCandidate = {
      providerId: 'p1',
      profileId: 'prof1',
      model: 'm1',
      effort: 'default',
      contextWindowTokens: 128_000,
      summaryThresholdTokens: 96_000,
      provider: provider1,
      supportsVision: false,
      visionCapability: 'unsupported',
    };
    const routerCtx = {
      db,
      runtime: {} as never,
      opts: { transientRetryDelaysMs: [0] },
      activeUserRequests: new Map<string, number>(),
      activeProviderRequests: new Map<string, number>(),
      providerCooldownUntil: new Map<string, number>(),
      routeCooldownUntil: new Map<string, number>(),
      pinnedCandidate: new Map(),
      routePinUsers: new Map(),
      isDemoForced: () => false,
      getAdaptationState: () => ({
        dropped: new Set<string>(),
        stripReasoning: false,
        useMaxCompletionTokens: false,
        toolImagesAsMessage: false,
      }),
      buildProviderForCandidate: async (c: ResolvedCandidate) => c.provider!,
      recordObservedContextCeiling: vi.fn(),
      recordLog: vi.fn(),
      trimRoutePins: vi.fn(),
    };

    const resetSpy = vi.fn();
    const events: StreamEvent[] = [];
    for await (const item of streamWithFallback(
      routerCtx,
      [cand1],
      agent.id,
      {
        messages: [{ role: 'user', content: 'test' }],
        onSpeculativeToolsReset: resetSpy,
      },
    )) {
      events.push(item.event);
    }
    expect(attempts).toBe(2);
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === 'text' && e.delta === 'Recovered cleanly.')).toBe(true);

    // turn-retry.settle discards speculative tools on stopReason='error' or 'length', while keeping complete 'tool_calls'/'stop'
    const mkStepStream = () => {
      const discardAll = vi.fn();
      const stepAbort = new AbortController();
      const delivery = new TurnDelivery(turns, agent.id, false);
      const stream = createStepStream(
        {
          db,
          bus,
          turnSteer: new TurnSteerController(),
          results: new ToolResultPublisher({ db, bus, boxManager: {} as BoxManager }),
        },
        {
          conversation: agent,
          speaker: agent,
          userId: 'u1',
          requestId: 'req-settle',
          isGroup: false,
          delivery,
          streamingRepliesEnabled: false,
          isSilenceAllowedTurn: false,
          verifyingReply: false,
          stepSignal: stepAbort.signal,
          stepAbort,
          stepTools: { prefetch: vi.fn(), discardAll } as never,
          steerHandle: null,
        },
      );
      return { stream, discardAll, delivery };
    };

    const mkRetries = (delivery: TurnDelivery) =>
      createTurnRetries(
        {
          db,
          bus,
          turnSteer: new TurnSteerController(),
          history: { isCompanionOrConciseBot: () => false } as never,
          summaries: {} as never,
          summarizer: {} as never,
          backgroundJobs: { listJobs: () => [] } as never,
          listSubagents: () => [],
          isDemoLlmMode: () => false,
          invalidateSentPrefixState: () => {},
        },
        {
          conversation: agent,
          speaker: agent,
          signal: new AbortController().signal,
          messages: [{ role: 'user', content: 'hi' }],
          turnToolNamesUsed: [],
          addReminder: () => {},
          steerHandle: null,
          turnState: new TurnStateHandle({ maxSteps: 6 }),
          delivery,
          verificationTracker: new TurnVerificationTracker(),
          isSilenceAllowedTurn: false,
        },
      );

    // Case A: stopReason === 'error' discards speculative tools and returns 'stop'
    const sErr = mkStepStream();
    sErr.stream.accept({ type: 'tool-call', call: { id: 'c1', name: 'box_exec', arguments: { cmd: 'ls' } } }, cand1);
    sErr.stream.accept({ type: 'done', stopReason: 'error' }, cand1);
    const rErr = mkRetries(sErr.delivery);
    expect(rErr.settle(sErr.stream, new Set(['box_exec']))).toBe('stop');
    expect(sErr.discardAll).toHaveBeenCalledTimes(1);
    expect(sErr.stream.toolCalls).toHaveLength(0);

    // Case B: stopReason === 'length' discards speculative tools and returns 'retry' (length continuation)
    const sLen = mkStepStream();
    sLen.stream.accept({ type: 'tool-call', call: { id: 'c2', name: 'box_read_file', arguments: { path: 'a' } } }, cand1);
    sLen.stream.accept({ type: 'done', stopReason: 'length' }, cand1);
    const rLen = mkRetries(sLen.delivery);
    expect(rLen.settle(sLen.stream, new Set(['box_read_file']))).toBe('retry');
    expect(sLen.discardAll).toHaveBeenCalledTimes(1);
    expect(sLen.stream.toolCalls).toHaveLength(0);

    // Case C: legitimate multi-tool batch ending with 'tool_calls' or 'stop' is untouched
    for (const reason of ['tool_calls', 'stop'] as const) {
      const sOk = mkStepStream();
      sOk.stream.accept({ type: 'tool-call', call: { id: 'ok1', name: 'box_read_file', arguments: { path: 'a' } } }, cand1);
      sOk.stream.accept({ type: 'tool-call', call: { id: 'ok2', name: 'box_list_files', arguments: { path: '.' } } }, cand1);
      sOk.stream.accept({ type: 'done', stopReason: reason }, cand1);
      const rOk = mkRetries(sOk.delivery);
      expect(rOk.settle(sOk.stream, new Set(['box_read_file', 'box_list_files']))).toBe('tools');
      expect(sOk.discardAll).not.toHaveBeenCalled();
      expect(sOk.stream.toolCalls).toHaveLength(2);
    }

    // OpenAI Responses skips incomplete/failed function_call output_item.done
    const respProvider = createOpenAiResponsesProvider(
      { id: 'r', name: 'R', apiFormat: 'openai-responses', baseUrl: 'https://api.example.invalid/v1', apiKey: 'k' },
      async () =>
        new Response(
          [
            'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"id":"fc1","type":"function_call","call_id":"call_1","name":"box_exec","status":"incomplete","arguments":"{\\"cmd\\":"}}\n\n',
            'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}\n\n',
          ].join(''),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
    );
    const respEvents: StreamEvent[] = [];
    for await (const ev of respProvider.stream({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] })) {
      respEvents.push(ev);
    }
    expect(respEvents).toEqual([{ type: 'done', stopReason: 'length' }]);
  });

  it('[P0 #2] OpenAiChatDecoder appends delta arguments to activeToolIndex when both index and id are omitted', async () => {
    const sse = [
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ id: 'call_1', function: { name: 'box_read_file', arguments: '{"path":' } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ function: { arguments: '"README.md"}' } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ id: 'call_2', function: { name: 'box_list_files', arguments: '{"path":' } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ function: { arguments: '"."}' } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');

    const provider = createOpenAiChatProvider(
      { id: 'gem', name: 'Gem', apiFormat: 'openai', baseUrl: 'https://api.example.invalid/v1', apiKey: 'k' },
      async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    );
    const calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
    for await (const ev of provider.stream({ model: 'gemini-2.5-pro', messages: [{ role: 'user', content: 'read' }] })) {
      if (ev.type === 'tool-call') calls.push(ev.call);
    }
    expect(calls).toEqual([
      { id: 'call_1', name: 'box_read_file', arguments: { path: 'README.md' } },
      { id: 'call_2', name: 'box_list_files', arguments: { path: '.' } },
    ]);
  });

  it('[P1 #1] places KV-cache cache_control breakpoints on multimodal & image-only user turns (OpenRouter & Anthropic)', async () => {
    const orBodies: Array<Record<string, unknown>> = [];
    const orProvider = createOpenAiChatProvider(
      { id: 'or', name: 'OpenRouter', apiFormat: 'openai', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-or' },
      async (_url, init) => {
        orBodies.push(JSON.parse(String(init.body)));
        return new Response(
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      },
    );

    const drainOr = async (messages: ChatMessage[]) => {
      for await (const _ev of orProvider.stream({ model: 'anthropic/claude-sonnet-4-5', messages, promptCache: true })) {
        // drain
      }
    };

    // 1) Multimodal user turn: text + image -> cache_control on final eligible content part (covering image too)
    await drainOr([
      { role: 'system', content: 'System prompt' },
      { role: 'user', content: 'Describe this', images: [{ mimeType: 'image/png', base64: PNG_1X1_BASE64 }] },
    ]);
    const orMultiParts = ((orBodies[0]!.messages as Array<{ role: string; content: unknown }>)[1]!.content) as Array<Record<string, unknown>>;
    expect(orMultiParts[0]!.cache_control).toBeUndefined();
    expect(orMultiParts[1]!.type).toBe('image_url');
    expect(orMultiParts[1]!.cache_control).toEqual({ type: 'ephemeral' });

    // 2) Image-only user turn (with volatile system-reminder) -> skips reminder text, puts cache_control on image_url
    await drainOr([
      { role: 'system', content: 'System prompt' },
      { role: 'system', content: 'Volatile tail', volatileTail: true },
      { role: 'user', content: '', images: [{ mimeType: 'image/png', base64: PNG_1X1_BASE64 }] },
    ]);
    const orImgOnlyParts = ((orBodies[1]!.messages as Array<{ role: string; content: unknown }>)[1]!.content) as Array<Record<string, unknown>>;
    expect(orImgOnlyParts[0]!.cache_control).toBeUndefined();
    expect(orImgOnlyParts[1]!.type).toBe('image_url');
    expect(orImgOnlyParts[1]!.cache_control).toEqual({ type: 'ephemeral' });

    // 3) Anthropic image-only user turn (first user turn & follow-up image-only turn)
    const anthBodies: Array<Record<string, unknown>> = [];
    const anthProvider = createAnthropicProvider(
      { id: 'anth', name: 'Anth', apiFormat: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', apiKey: 'sk-ant' },
      async (_url, init) => {
        anthBodies.push(JSON.parse(String(init.body)));
        return new Response(
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      },
    );
    for await (const _ev of anthProvider.stream({
      model: 'claude-sonnet-4-5',
      promptCache: true,
      messages: [
        { role: 'system', content: 'System prompt' },
        { role: 'user', content: '', images: [{ mimeType: 'image/png', base64: PNG_1X1_BASE64 }] },
        { role: 'assistant', content: 'I see a pixel.' },
        { role: 'user', content: '', images: [{ mimeType: 'image/jpeg', base64: PNG_1X1_BASE64 }] },
      ],
    })) {
      // drain
    }
    const anthMsgs = anthBodies[0]!.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(anthMsgs[0]!.content[0]!.cache_control).toEqual({ type: 'ephemeral' });
    expect(anthMsgs[2]!.content[0]!.cache_control).toEqual({ type: 'ephemeral' });
  });

  it('[P1 #2 & #3] avoids duplicate transcript reads on Step 0, skips prewarm on warm prefix & filled budgets, defers Box upload off TTFT, and gates runtime persistence on assertLive', async () => {
    const { server, admin } = await makeServer();
    const bot = server.db.getAgentRecord('main')!;
    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });

    // 1) Step 0 hydrates deferred tools from preloaded window -> single getActiveTranscriptAfterSeq call even on cold turn 1
    const getAfterSeqSpy = vi.spyOn(server.db, 'getActiveTranscriptAfterSeq');
    const historyInst = (
      server.kernel as unknown as {
        history: {
          buildChatHistory: (id: string, sp: AgentRecord, o: Record<string, unknown>) => ChatMessage[];
          getEffectiveActivatedTools: (convId: string) => Set<string>;
        };
      }
    ).history;
    const origBuildHistory = historyInst.buildChatHistory.bind(historyInst);
    let callsBeforeBuild = -1;
    let callsAfterBuild = -1;
    let callsAtFirstStream = -1;
    vi.spyOn(historyInst, 'buildChatHistory').mockImplementation((...args) => {
      callsBeforeBuild = getAfterSeqSpy.mock.calls.length;
      const res = origBuildHistory(...(args as [string, AgentRecord, Record<string, unknown>]));
      callsAfterBuild = getAfterSeqSpy.mock.calls.length;
      return res;
    });
    const origStream = server.router.streamWithFallback.bind(server.router);
    vi.spyOn(server.router, 'streamWithFallback').mockImplementation((...args) => {
      if (callsAtFirstStream === -1) callsAtFirstStream = getAfterSeqSpy.mock.calls.length;
      return origStream(...args);
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'tool-call',
      id: 'tc-hist-1',
      toolCallId: 'call-hist-1',
      name: 'ListPlugins',
      input: {},
      status: 'done',
      requestId: 'req-hist',
      timestampMs: Date.now() - 5000,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'tool-result',
      id: 'tr-hist-1',
      toolCallId: 'call-hist-1',
      output: { ok: true },
      isError: false,
      requestId: 'req-hist',
      timestampMs: Date.now() - 4500,
    });
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'First cold turn', clientNonce: 'w40-cold-1' });
    await server.kernel.drainAgent('main');
    expect(callsBeforeBuild).toBe(1);
    expect(callsAfterBuild).toBe(1);
    expect(callsAtFirstStream).toBe(1);
    expect(historyInst.getEffectiveActivatedTools('main').has('ListPlugins')).toBe(true);

    // 2) Warm-prefix turn in runBotLoop passes only tail entries to prewarmTranscriptAttachments
    const prewarmSpy = vi.spyOn(
      (server.kernel as unknown as { turnAttachments: TurnAttachments }).turnAttachments,
      'prewarmTranscriptAttachments',
    );
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Warm turn 2', clientNonce: 'w40-warm-2' });
    await server.kernel.drainAgent('main');
    expect(prewarmSpy).toHaveBeenCalled();
    const passedEntries = prewarmSpy.mock.calls.at(-1)?.[1] ?? [];
    expect(passedEntries.some((e) => e.id === 'tc-hist-1')).toBe(false);

    // 3) prewarmTranscriptAttachments stops reading text files once 48 KiB excerpt budget is filled
    const readTextAsyncSpy = vi.spyOn(server.attachments, 'readTextAsync');
    const big1 = server.attachments.uploadSingle('main', admin.id, 'b1.txt', Buffer.from('A'.repeat(30 * 1024)).toString('base64'));
    const big2 = server.attachments.uploadSingle('main', admin.id, 'b2.txt', Buffer.from('B'.repeat(30 * 1024)).toString('base64'));
    const big3 = server.attachments.uploadSingle('main', admin.id, 'b3.txt', Buffer.from('C'.repeat(30 * 1024)).toString('base64'));
    const ta = new TurnAttachments({
      db: server.db,
      boxManager: server.boxManager,
      attachments: server.attachments,
    });
    await ta.prewarmTranscriptAttachments('main', [
      { kind: 'user-attachment', id: 'ba1', file_path: big1.path, file_name: 'b1.txt', mimeType: 'text/plain' },
      { kind: 'user-attachment', id: 'ba2', file_path: big2.path, file_name: 'b2.txt', mimeType: 'text/plain' },
      { kind: 'user-attachment', id: 'ba3', file_path: big3.path, file_name: 'b3.txt', mimeType: 'text/plain' },
    ] as never);
    expect(readTextAsyncSpy).toHaveBeenCalledTimes(2);

    // 4) syncTurnAttachmentsToBox with deferUploads does not block initial return, while awaitPendingBoxSync waits for upload
    let releaseUpload!: () => void;
    const uploadGate = new Promise<void>((resolve) => {
      releaseUpload = resolve;
    });
    const writeFileChunk = vi.fn(async () => {
      await uploadGate;
    });
    const boxMgr = {
      isBoxDisabledForAgent: () => false,
      getClientForAgent: () => ({ writeFileChunk }),
      resolveBoxForAgent: () => ({ kind: 'box', mode: 'box', boxId: 'b1' }),
      getDefaultEndpoint: () => ({ execBaseUrl: 'http://127.0.0.1:9000' }),
    } as unknown as BoxManager;
    const taDeferred = new TurnAttachments({ db: server.db, boxManager: boxMgr, attachments: server.attachments });
    const synced = await taDeferred.syncTurnAttachmentsToBox(
      'main',
      [{ kind: 'user-attachment', id: 'def1', file_path: big1.path, file_name: 'b1.txt' }] as never,
      { deferUploads: true },
    );
    expect(synced).toHaveLength(1);
    expect(synced[0]!.boxPath).toContain('b1.txt');
    let boxWaitDone = false;
    const waitP = taDeferred.awaitPendingBoxSync('main').then(() => {
      boxWaitDone = true;
    });
    await Promise.resolve();
    expect(boxWaitDone).toBe(false);
    releaseUpload();
    await waitP;
    expect(boxWaitDone).toBe(true);
    expect(writeFileChunk).toHaveBeenCalled();

    // 5) buildChatHistory checks assertLive before persisting runtime-context / lastRuntimeDigest
    const beforeBaseline = server.db.getPromptBaseline('main:main:parent:chat');
    const appendSpy = vi.spyOn(server.db, 'appendTranscriptEntry');
    const history = (server.kernel as unknown as { history: { buildChatHistory: (id: string, sp: AgentRecord, o: Record<string, unknown>) => ChatMessage[] } }).history;
    expect(() =>
      history.buildChatHistory('main', bot, {
        userId: admin.id,
        pinSystemBaseline: true,
        externalMemorySection: '<external-memory-data>changed</external-memory-data>',
        assertLive: () => {
          throw new Error('aborted');
        },
      }),
    ).toThrow('aborted');
    expect(appendSpy).not.toHaveBeenCalled();
    expect(server.db.getPromptBaseline('main:main:parent:chat')?.lastRuntimeDigest).toBe(
      beforeBaseline?.lastRuntimeDigest,
    );

    // 6) planContext parallelizes multi-image optimization
    const imgMessages: ChatMessage[] = [
      {
        role: 'user',
        content: 'Two images',
        images: [
          { mimeType: 'image/png', base64: PNG_1X1_BASE64 },
          { mimeType: 'image/png', base64: PNG_1X1_BASE64 },
        ],
      },
    ];
    const planned = await planContext(imgMessages, { maxContextTokens: 128_000 });
    expect(planned.messages).toHaveLength(1);
  });

  it('[P1 #4] enforces MAX_DOC_EXTRACT_BYTES, nested <w:p> depth, lazy sharedStrings & O(R log R) CMap, and bounded MCP reads', async () => {
    // 1) MAX_DOC_EXTRACT_BYTES enforced in doc-extract
    const hugeFakePdf = Buffer.alloc(MAX_DOC_EXTRACT_BYTES + 1);
    hugeFakePdf.write('%PDF-1.4\n', 0, 'latin1');
    expect(extractPdfText(hugeFakePdf)).toBe('');
    expect(extractDocumentText(hugeFakePdf, 'big.pdf')).toEqual({ kind: 'empty', text: '', truncated: false });

    // 2) Nested <w:p> depth preserves trailing text in outer paragraph
    const nestedDocx = buildZipBuffer([
      {
        name: 'word/document.xml',
        data: '<w:document><w:body><w:p><w:r><w:t>Outer </w:t></w:r><w:txbxContent><w:p><w:r><w:t>Inner</w:t></w:r></w:p></w:txbxContent><w:r><w:t> After</w:t></w:r></w:p></w:body></w:document>',
      },
    ]);
    expect(extractDocxText(nestedDocx)).toBe('Outer Inner After');

    // 3) Bounded maxChars stops DOCX paragraph parsing and XLSX sharedStrings parsing early
    const manyParas = `<w:document><w:body>${'<w:p><w:r><w:t>ParagraphLine12345</w:t></w:r></w:p>'.repeat(500)}</w:body></w:document>`;
    const boundedDocx = buildZipBuffer([{ name: 'word/document.xml', data: manyParas }]);
    expect(extractDocxText(boundedDocx, 100).length).toBeLessThanOrEqual(100);

    const sst = `<sst>${Array.from({ length: 200 }, (_, i) => `<si><t>Str_${i}_${'X'.repeat(50)}</t></si>`).join('')}</sst>`;
    const sheet = '<worksheet><sheetData><row><c t="s"><v>0</v></c></row><row><c t="s"><v>1</v></c></row><row><c t="s"><v>2</v></c></row></sheetData></worksheet>';
    const xlsxBuf = buildZipBuffer([
      { name: 'xl/sharedStrings.xml', data: sst },
      { name: 'xl/worksheets/sheet1.xml', data: sheet },
    ]);
    const xlsxText = extractXlsxText(xlsxBuf, 80);
    expect(xlsxText).toContain('Str_0_');
    expect(xlsxText.length).toBeLessThanOrEqual(80);

    // 4) O(R log R) CMap sweep handles 4,000 overlapping bfrange entries quickly
    const bfranges: string[] = [];
    for (let i = 0; i < 4000; i++) {
      const lo = i.toString(16).padStart(4, '0');
      const hi = Math.min(4095, i + 500).toString(16).padStart(4, '0');
      bfranges.push(`<${lo}> <${hi}> <0041>`);
    }
    const cmap = `begincodespacerange <0000> <FFFF> endcodespacerange beginbfrange ${bfranges.join('\n')} endbfrange`;
    const stream = 'BT /F1 12 Tf <0FFF> Tj ET';
    const pdf = Buffer.from(
      [
        '%PDF-1.4',
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
        '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
        '3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 << /Type /Font /Subtype /Type0 /ToUnicode 5 0 R >> >> >> /Contents 4 0 R >> endobj',
        `4 0 obj << /Length ${stream.length} >> stream\n${stream}\nendstream endobj`,
        `5 0 obj << /Length ${cmap.length} >> stream\n${cmap}\nendstream endobj`,
        '%%EOF',
      ].join('\n'),
      'latin1',
    );
    const t0 = performance.now();
    const pdfOut = extractPdfText(pdf);
    expect(performance.now() - t0).toBeLessThan(200);
    expect(pdfOut.length).toBeGreaterThan(0);

    // 5) MCP rokbot_attachment_read caps rich doc & text reads
    const { db } = makeTempDb('mcp-cap');
    const attSvc = new AttachmentService(db);
    const attDir = path.join(db.agentsDir, 'mcp-cap', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    const hugePdf = path.join(attDir, 'huge.pdf');
    fs.writeFileSync(hugePdf, '%PDF-1.4\n');
    fs.truncateSync(hugePdf, MAX_DOC_EXTRACT_BYTES + 1024);
    const mod = createConversationsModule({
      db,
      attachments: attSvc,
      kernel: {} as never,
      boxManager: {} as never,
    } as never);
    const readTool = mod.tools.find((t) => t.name === 'rokbot_attachment_read')!;
    const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');
    const res = await readTool.handler(
      { agentId: 'mcp-cap', path: hugePdf },
      { user: { id: 'u1', role: 'admin' }, scopes: new Set(['read']) } as never,
    );
    expect(readFileSyncSpy).not.toHaveBeenCalled();
    expect(JSON.parse((res.content[0] as { text: string }).text).returnedAs).toBe('metadata-only');
  });

  it('[P1 #5] resolves thumbnails with dedup/async FS, validates deleteLibraryFile containment, checks statSync when expectedSizeBytes is undefined, and runs library-canvases async', async () => {
    const { dir, db } = makeTempDb('att-p15');
    const svc = new AttachmentService(db);
    const libDir = path.join(db.agentsDir, 'att-p15', 'library');
    const attDir = path.join(db.agentsDir, 'att-p15', 'attachments');
    fs.mkdirSync(libDir, { recursive: true });
    fs.mkdirSync(attDir, { recursive: true });

    // 1) deleteLibraryFile & deleteLibraryFileAsync block traversal & symlinks
    const outside = path.join(dir, 'outside.txt');
    fs.writeFileSync(outside, 'keep');
    fs.symlinkSync(outside, path.join(libDir, 'evil-link.txt'));
    expect(() => svc.deleteLibraryFile('att-p15', 'evil-link.txt')).toThrow(HttpError);
    await expect(svc.deleteLibraryFileAsync('att-p15', 'evil-link.txt')).rejects.toMatchObject({ status: 403 });
    expect(() => svc.deleteLibraryFile('../other', 'a.txt')).toThrow(HttpError);
    expect(fs.existsSync(outside)).toBe(true);

    // 2) resolveScaledImageThumbnail uses async open (0 openSync/readSync) & deduplicates in-flight small/no-scale checks
    const bigPngPath = path.join(attDir, 'small-dims.png');
    // Write a >48KB PNG with 1x1 IHDR so it hits async dimension read path without invoking external sips/ffmpeg
    const paddedPng = Buffer.concat([Buffer.from(PNG_1X1_BASE64, 'base64'), Buffer.alloc(64 * 1024)]);
    fs.writeFileSync(bigPngPath, paddedPng);
    const openSyncSpy = vi.spyOn(fs, 'openSync');
    const thumbRes = await Promise.all([
      resolveScaledImageThumbnail({
        absPath: bigPngPath,
        size: paddedPng.length,
        mtimeMs: Date.now(),
        contentType: 'image/png',
        maxWidth: 320,
        cacheDir: path.join(dir, 'thumbs'),
      }),
      resolveScaledImageThumbnail({
        absPath: bigPngPath,
        size: paddedPng.length,
        mtimeMs: Date.now(),
        contentType: 'image/png',
        maxWidth: 320,
        cacheDir: path.join(dir, 'thumbs'),
      }),
    ]);
    expect(thumbRes).toEqual([null, null]);
    expect(openSyncSpy).not.toHaveBeenCalled();

    // 3) resolveAttachmentFileCachedSync checks statSync even when expectedSizeBytes === undefined
    const notePath = path.join(attDir, 'mutated.txt');
    fs.writeFileSync(notePath, 'v1-content');
    const ta = new TurnAttachments({ db, boxManager: { isBoxDisabledForAgent: () => true } as never, attachments: svc });
    await ta.prewarmTranscriptAttachments('att-p15', [
      { kind: 'user-attachment', id: 'att-m1', file_path: notePath, file_name: 'mutated.txt', mimeType: 'text/plain' },
    ] as never);
    // Delete the file on disk: even with expectedSizeBytes undefined, buildUserChatMessage detects removal via statSync
    fs.unlinkSync(notePath);
    const msgAfterDelete = ta.buildUserChatMessage('att-p15', 'check', [
      { path: notePath, name: 'mutated.txt', mimeType: 'text/plain' },
    ]);
    expect(msgAfterDelete.content).not.toContain('v1-content');

    // 4) library-canvases async DELETE/GET/ticket/stream routes do not call statSync or unlinkSync
    const { server } = await makeServer();
    const { token } = server.auth.login(
      { username: 'admin', password: 'password123', deviceName: 'w40-test' },
      server.url,
    );
    await server.attachments.saveLibraryFileAsync('main', 'async.txt', Buffer.from('async-ok').toString('base64'), 'text/plain');
    const upAtt = await server.attachments.uploadSingleAsync('main', server.db.getAgentRecord('main')!.ownerUserId, 'clip.txt', Buffer.from('clip-ok').toString('base64'));
    const statSyncSpy = vi.spyOn(fs, 'statSync');
    const unlinkSyncSpy = vi.spyOn(fs, 'unlinkSync');

    const ticketRes = await fetch(`${server.url}/local/audio/ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', path: upAtt.path }),
    });
    expect(ticketRes.status).toBe(200);
    const streamRes = await fetch(`${server.url}/local/attachments/stream?agentId=main&path=${encodeURIComponent(upAtt.path)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(streamRes.status).toBe(200);
    expect(await streamRes.text()).toBe('clip-ok');
    const delRes = await fetch(`${server.url}/local/files`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', name: 'async.txt' }),
    });
    expect(delRes.status).toBe(200);
    expect(statSyncSpy).not.toHaveBeenCalled();
    expect(unlinkSyncSpy).not.toHaveBeenCalled();
  });
});
