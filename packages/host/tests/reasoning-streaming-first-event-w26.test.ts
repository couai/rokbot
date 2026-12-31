import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LlmProvider, StreamEvent } from '../src/kernel/providers/types.js';
import { ProviderError } from '../src/kernel/providers/types.js';
import { streamWithFallback } from '../src/kernel/router/stream.js';
import type { ResolvedCandidate } from '../src/kernel/router/types.js';
import { TurnDelivery } from '../src/kernel/turn-delivery.js';
import { createStepStream } from '../src/kernel/turn-stream.js';
import { createHostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void>> = [];

function makeTestServer(fetchImpl?: typeof fetch) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w26f-'));
  const workspace = path.join(dataDir, 'workspace');
  fs.mkdirSync(workspace);
  const server = createHostServer({
    dataDir,
    port: 0,
    forceDemoLlm: !fetchImpl,
    boxMode: 'host',
    hostBoxGuiEnabled: false,
    hostBoxWorkspaceDir: workspace,
    hostBoxWorkspaceIsolation: 'shared',
    hostBoxFullFs: false,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const { id: userId } = server.auth.setupFirstRun({ username: 'admin', password: 'test-password' });
  const speaker = server.db.getAgentRecord('main')!;
  return { server, userId, speaker, dataDir, workspace };
}

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe('Wave 26F: reasoning stream first-event pass-through & pre-visible failover reset', () => {
  it('emits onFirstSignal("reasoning"), sets firstTokenMs, and aborts runaway reasoning loops live before text or done', async () => {
    let pushChunk: ((chunk: string) => void) | null = null;
    let endStream: (() => void) | null = null;
    let resolveStreamReady!: () => void;
    const streamReady = new Promise<void>((resolve) => {
      resolveStreamReady = resolve;
    });

    const serverHttp = http.createServer(async (req, res) => {
      for await (const _ of req) { /* drain */ }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      pushChunk = (chunk: string) => res.write(chunk);
      endStream = () => res.end();
      resolveStreamReady();
    });
    cleanups.push(
      () => new Promise<void>((done) => serverHttp.close(() => done())),
    );
    await new Promise<void>((resolve) => serverHttp.listen(0, '127.0.0.1', resolve));
    const addr = serverHttp.address() as { port: number };
    const endpointUrl = `http://127.0.0.1:${addr.port}/v1`;

    const { server, speaker, userId } = makeTestServer(globalThis.fetch);
    server.router.updateConfig({
      version: 1,
      providers: [{ id: 'p-live', apiFormat: 'openai', baseUrl: endpointUrl, apiKey: 'sk-test' }],
      profiles: [{ id: 'prof-live', providerId: 'p-live', model: 'reasoning-model' }],
      defaultRoute: { profileId: 'prof-live', effort: 'high' },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    });

    const firstSignals: Array<{ kind: string; toolName?: string; at: number }> = [];
    const delivery = new TurnDelivery(server.kernel.turns, speaker.id, false);
    const stepAbort = new AbortController();
    const stream = createStepStream(
      {
        db: server.db,
        bus: server.bus,
        turnSteer: server.kernel.turnSteer,
        results: (server.kernel as unknown as { results: Parameters<typeof createStepStream>[0]['results'] }).results,
      },
      {
        conversation: speaker,
        speaker,
        userId,
        requestId: 'req-w26f-live',
        isGroup: false,
        delivery,
        streamingRepliesEnabled: true,
        isSilenceAllowedTurn: false,
        verifyingReply: false,
        stepSignal: stepAbort.signal,
        stepAbort,
        stepTools: { prefetch: vi.fn(), discardAll: vi.fn() } as unknown as Parameters<typeof createStepStream>[1]['stepTools'],
        steerHandle: null,
        onFirstSignal: (kind, toolName) => {
          firstSignals.push({ kind, toolName, at: Date.now() });
        },
      },
    );

    const loopPromise = (async () => {
      for await (const { event, candidate } of server.router.streamWithFallback(speaker.id, {
        messages: [{ role: 'user', content: 'solve this' }],
        signal: stepAbort.signal,
        onToolCallStart: (name) => stream.onToolCallStart(name),
        onSpeculativeToolsReset: () => stream.resetPreVisibleAttempt(),
      })) {
        stepAbort.signal.throwIfAborted();
        if (event.type !== 'usage') stream.accept(event, candidate);
        if (stream.loopDetected) break;
      }
    })();

    await streamReady;

    // Chunk 1: single reasoning delta (NO text, NO done!)
    pushChunk!(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: 'Step 1: analyzing problem.\n' }, finish_reason: null }] })}\n\n`,
    );

    // Wait briefly for SSE chunk to flow through streamWithFallback -> createStepStream
    await vi.waitFor(() => {
      expect(firstSignals).toHaveLength(1);
    });

    expect(firstSignals[0]).toMatchObject({ kind: 'reasoning' });
    expect(stream.reply.firstTokenMs).not.toBeNull();
    expect(stream.reasoning).toBe('Step 1: analyzing problem.\n');
    expect(stream.loopDetected).toBe(false);

    // Now stream repeated reasoning lines WITHOUT ever sending text or done.
    // SingleMessageLoopDetector must abort the step mid-reasoning in real time!
    const repeatedLine = 'Checking the exact same cyclic hypothesis over and over again.\n';
    for (let i = 0; i < 15; i++) {
      if (stream.loopDetected) break;
      pushChunk!(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: repeatedLine }, finish_reason: null }] })}\n\n`,
      );
      await new Promise((r) => setTimeout(r, 5));
    }

    await vi.waitFor(() => {
      expect(stream.loopDetected).toBe(true);
    });
    expect(stepAbort.signal.aborted).toBe(true);
    expect(stream.loopInfo()?.loopKind).toBeTruthy();

    endStream?.();
    await loopPromise.catch(() => {});
    stream.dispose(true);
  });

  it('wipes candidate 1 tentative reasoning, thinkingBlocks, speculative tools, usage, and first-signal state on pre-visible failover', async () => {
    const { server, speaker, userId } = makeTestServer();

    const makeCandidate = (providerId: string, profileId: string, model: string, provider: LlmProvider): ResolvedCandidate => ({
      providerId,
      profileId,
      model,
      effort: 'high',
      contextWindowTokens: 128_000,
      summaryThresholdTokens: 96_000,
      provider,
      supportsVision: true,
      visionCapability: 'supported',
    });

    const provider1: LlmProvider = {
      id: 'p1',
      apiFormat: 'anthropic',
      async *stream() {
        yield { type: 'reasoning', delta: 'Candidate 1 aborted reasoning. ' };
        yield {
          type: 'reasoning-signature',
          signature: 'sig-cand-1-aborted',
          thinking: 'Candidate 1 aborted reasoning. ',
          origin: { apiFormat: 'anthropic', providerId: 'p1', model: 'm1' },
        };
        // Usage emitted before failure MUST remain buffered and never leak to downstream
        yield { type: 'usage', usage: { input: 999, output: 111, reasoning: 88 } };
        yield {
          type: 'tool-call',
          call: { id: 'tc-cand-1', name: 'box_list_files', arguments: { path: '.' } },
        };
        throw new ProviderError('upstream overloaded mid-reasoning', 503, true, 'p1');
      },
    };

    const provider2: LlmProvider = {
      id: 'p2',
      apiFormat: 'anthropic',
      async *stream() {
        await new Promise((r) => setTimeout(r, 15));
        yield { type: 'reasoning', delta: 'Candidate 2 fresh thought.' };
        yield {
          type: 'reasoning-signature',
          signature: 'sig-cand-2-ok',
          thinking: 'Candidate 2 fresh thought.',
          origin: { apiFormat: 'anthropic', providerId: 'p2', model: 'm2' },
        };
        yield { type: 'usage', usage: { input: 200, output: 25, reasoning: 12 } };
        yield { type: 'text', delta: 'Clean answer from candidate 2.' };
        yield { type: 'done', stopReason: 'stop' };
      },
    };

    const cand1 = makeCandidate('p1', 'prof1', 'm1', provider1);
    const cand2 = makeCandidate('p2', 'prof2', 'm2', provider2);

    const firstSignals: Array<{ kind: string; toolName?: string; at: number }> = [];
    const seenUsage: Array<{ providerId: string; input: number; output: number }> = [];
    let resetAtMs = 0;
    let firstSignalAtCand1 = 0;

    const delivery = new TurnDelivery(server.kernel.turns, speaker.id, false);
    const stepAbort = new AbortController();
    const discardAll = vi.fn();
    const prefetch = vi.fn();
    const stream = createStepStream(
      {
        db: server.db,
        bus: server.bus,
        turnSteer: server.kernel.turnSteer,
        results: (server.kernel as unknown as { results: Parameters<typeof createStepStream>[0]['results'] }).results,
      },
      {
        conversation: speaker,
        speaker,
        userId,
        requestId: 'req-w26f-failover',
        isGroup: false,
        delivery,
        streamingRepliesEnabled: false,
        isSilenceAllowedTurn: false,
        verifyingReply: false,
        stepSignal: stepAbort.signal,
        stepAbort,
        stepTools: { prefetch, discardAll } as unknown as Parameters<typeof createStepStream>[1]['stepTools'],
        steerHandle: null,
        onFirstSignal: (kind, toolName) => {
          firstSignals.push({ kind, toolName, at: Date.now() });
          if (firstSignals.length === 1) firstSignalAtCand1 = Date.now();
        },
      },
    );

    const ctx = {
      db: server.db,
      runtime: (server.router as unknown as { runtime: never }).runtime,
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

    let finalCand: ResolvedCandidate = cand1;
    for await (const { event, candidate } of streamWithFallback(
      ctx,
      [cand1, cand2],
      speaker.id,
      {
        messages: [{ role: 'user', content: 'hi' }],
        signal: stepAbort.signal,
        onToolCallStart: (name) => stream.onToolCallStart(name),
        onSpeculativeToolsReset: () => {
          resetAtMs = Date.now();
          stream.resetPreVisibleAttempt();
        },
      },
    )) {
      finalCand = candidate;
      if (event.type === 'usage') {
        seenUsage.push({ providerId: candidate.providerId, input: event.usage.input, output: event.usage.output });
      } else {
        stream.accept(event, candidate);
      }
    }
    stream.finish();

    expect(finalCand.profileId).toBe('prof2');
    expect(discardAll).toHaveBeenCalledTimes(1);
    expect(resetAtMs).toBeGreaterThanOrEqual(firstSignalAtCand1);

    // First signal fired live for candidate 1, was reset on failover, and fired again for candidate 2
    expect(firstSignals.map((s) => s.kind)).toEqual(['reasoning', 'reasoning']);
    expect(stream.reply.firstTokenMs).not.toBeNull();
    expect(stream.reply.firstTokenMs!).toBeGreaterThanOrEqual(resetAtMs);

    // Candidate 1's buffered usage was dropped; only candidate 2's usage was emitted
    expect(seenUsage).toEqual([{ providerId: 'p2', input: 200, output: 25 }]);

    // Candidate 1's reasoning, thinkingBlocks, and speculative tool calls were wiped cleanly
    expect(stream.reasoning).toBe('Candidate 2 fresh thought.');
    expect(stream.toolCalls).toEqual([]);
    const msg = stream.assistantMessage(finalCand);
    expect(msg.content).toBe('Clean answer from candidate 2.');
    expect(msg.reasoning).toBe('Candidate 2 fresh thought.');
    expect(msg.thinkingBlocks).toEqual([
      {
        thinking: 'Candidate 2 fresh thought.',
        signature: 'sig-cand-2-ok',
        origin: { apiFormat: 'anthropic', providerId: 'p2', model: 'm2' },
      },
    ]);

    stream.dispose(false);
  });

  it('distinguishes resetSpeculativeTools (tool-only) from resetPreVisibleAttempt (full pre-visible state)', () => {
    const { server, speaker, userId } = makeTestServer();
    const delivery = new TurnDelivery(server.kernel.turns, speaker.id, false);
    const stepAbort = new AbortController();
    const discardAll = vi.fn();
    const firstSignals: string[] = [];

    const stream = createStepStream(
      {
        db: server.db,
        bus: server.bus,
        turnSteer: server.kernel.turnSteer,
        results: (server.kernel as unknown as { results: Parameters<typeof createStepStream>[0]['results'] }).results,
      },
      {
        conversation: speaker,
        speaker,
        userId,
        requestId: 'req-w26f-reset-distinction',
        isGroup: false,
        delivery,
        streamingRepliesEnabled: false,
        isSilenceAllowedTurn: false,
        verifyingReply: false,
        stepSignal: stepAbort.signal,
        stepAbort,
        stepTools: { prefetch: vi.fn(), discardAll } as unknown as Parameters<typeof createStepStream>[1]['stepTools'],
        steerHandle: null,
        onFirstSignal: (kind) => firstSignals.push(kind),
      },
    );

    const cand = {
      providerId: 'p1',
      profileId: 'prof1',
      model: 'm1',
      effort: 'high',
      contextWindowTokens: 128_000,
      summaryThresholdTokens: 96_000,
      provider: { apiFormat: 'anthropic' },
    } as unknown as ResolvedCandidate;

    stream.accept({ type: 'reasoning', delta: 'Some reasoning' }, cand);
    stream.accept({ type: 'reasoning-signature', signature: 'sig-1', thinking: 'Some reasoning' }, cand);
    stream.accept({ type: 'tool-call', call: { id: 'tc-1', name: 'box_list_files', arguments: {} } }, cand);

    // Speculative tool reset clears tools without wiping reasoning or first-signal state
    stream.resetSpeculativeTools();
    expect(discardAll).toHaveBeenCalledTimes(1);
    expect(stream.toolCalls).toHaveLength(0);
    expect(stream.reasoning).toBe('Some reasoning');
    expect(stream.assistantMessage(cand).thinkingBlocks).toHaveLength(1);
    expect(firstSignals).toEqual(['reasoning']);

    // Full pre-visible attempt reset clears reasoning, thinkingBlocks, firstSignalEmitted, and firstTokenMs
    stream.resetPreVisibleAttempt();
    expect(stream.reasoning).toBe('');
    expect(stream.assistantMessage(cand).thinkingBlocks).toBeUndefined();
    expect(stream.reply.firstTokenMs).toBeNull();

    stream.accept({ type: 'reasoning', delta: 'Retry reasoning' }, cand);
    expect(firstSignals).toEqual(['reasoning', 'reasoning']);
    expect(stream.reply.firstTokenMs).not.toBeNull();

    stream.dispose(false);
  });

  it('publishes tool-progress(phase: reasoning) live during an end-to-end turn before text arrives and recovers cleanly on Anthropic failover', async () => {
    let attempt = 0;
    let releasePrimaryFinish!: () => void;
    let primaryReasoningSent!: () => void;
    const primaryReasoningReady = new Promise<void>((r) => { primaryReasoningSent = r; });

    const fetchImpl: typeof fetch = async (url) => {
      const urlStr = String(url);
      attempt += 1;
      if (urlStr.includes('primary.invalid')) {
        if (attempt > 1) {
          return new Response(
            JSON.stringify({ error: { type: 'overloaded_error', message: 'Overloaded on retry' } }),
            { status: 503, headers: { 'content-type': 'application/json' } },
          );
        }
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(
              encoder.encode(
                'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":50,"output_tokens":1}}}\n\n' +
                  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n' +
                  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Primary aborted thinking"}}\n\n' +
                  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_primary_abort"}}\n\n' +
                  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
              ),
            );
            primaryReasoningSent();
            await new Promise<void>((resolve) => { releasePrimaryFinish = resolve; });
            controller.enqueue(
              encoder.encode(
                'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded mid-thinking"}}\n\n',
              ),
            );
            controller.close();
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }

      const sse =
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_2","usage":{"input_tokens":75,"output_tokens":1}}}\n\n' +
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n' +
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Backup clean thinking"}}\n\n' +
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_backup_ok"}}\n\n' +
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n' +
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Backup final answer."}}\n\n' +
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n' +
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":14}}\n\n' +
        'event: message_stop\ndata: {"type":"message_stop"}\n\n';
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };

    const { server, userId } = makeTestServer(fetchImpl);
    await server.start(false);
    server.router.updateConfig({
      version: 1,
      providers: [
        { id: 'p-prim', apiFormat: 'anthropic', baseUrl: 'https://primary.invalid/v1', apiKey: 'sk-1' },
        { id: 'p-back', apiFormat: 'anthropic', baseUrl: 'https://backup.invalid/v1', apiKey: 'sk-2' },
      ],
      profiles: [
        { id: 'prof-prim', providerId: 'p-prim', model: 'claude-prim' },
        { id: 'prof-back', providerId: 'p-back', model: 'claude-back' },
      ],
      defaultRoute: {
        profileId: 'prof-prim',
        effort: 'high',
        fallbacks: [{ profileId: 'prof-back', effort: 'high' }],
      },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    });

    const progressEvents: Array<{ phase?: string; at: number }> = [];
    const origPublish = server.bus.publish.bind(server.bus);
    vi.spyOn(server.bus, 'publish').mockImplementation((channel, payload, scope) => {
      if (channel === 'transcript') {
        const entry = (payload as { entry?: { kind?: string; phase?: string } }).entry;
        if (entry?.kind === 'tool-progress') {
          progressEvents.push({ phase: entry.phase, at: Date.now() });
        }
      }
      return origPublish(channel, payload, scope);
    });

    server.kernel.sendPrompt({ agentId: 'main', userId, prompt: 'Think carefully', clientNonce: 'w26f-e2e' });

    // Primary has ONLY emitted thinking so far (no text, no done, still open).
    // tool-progress(phase: 'reasoning') MUST already be published!
    await primaryReasoningReady;
    await vi.waitFor(() => {
      expect(progressEvents.some((p) => p.phase === 'reasoning')).toBe(true);
    });

    // Now fail primary mid-reasoning so router fails over to backup
    releasePrimaryFinish();
    await server.kernel.drainAgent('main');

    const tail = server.db.getTranscriptTail('main', undefined, 20).entries;
    const replies = tail
      .filter((e) => e.kind === 'send-message')
      .map((e) => (e as { message?: { content?: string } }).message?.content);
    expect(replies).toContain('Backup final answer.');
    expect(progressEvents.filter((p) => p.phase === 'reasoning')).toHaveLength(2);
  });
});
