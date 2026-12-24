import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import {
  classifyAutoReviewAction,
  keepsEveryWord,
  parseAutoReviewJson,
  readAutoReviewClassification,
  ReviewOutputError,
  RULE_EFFECT,
} from '../src/kernel/auto-review.js';
import {
  isTransientProviderDecodeError,
  optimizeMessageImages,
  resetImageCache,
  StreamingToolPrefetcher,
  TOOL_SCREENSHOT_OBSERVATION_PREFIX,
  type CompressedImageResult,
} from '../src/kernel/engine/index.js';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { ModelRouter } from '../src/kernel/router.js';
import { HostDatabase } from '../src/storage/db.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const mockServers: Array<{ close: () => Promise<void> }> = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  resetImageCache();
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(mockServers.splice(0).map((m) => m.close()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makePngBuffer(width: number, height: number, fillBytes = 100): Buffer {
  const buf = Buffer.alloc(32 + fillBytes);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-p4-db-'));
  tmpDirs.push(dir);
  return new HostDatabase(path.join(dir, 'host.sqlite'));
}

async function bootOpenAiServer(baseUrl: string) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-p4-srv-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'Phase4Test' });
  server.db.saveModelConfig(
    {
      version: 1,
      providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl, apiKey: 'sk-mock-key-1234' }],
      profiles: [
        {
          id: 'prof-mock',
          name: 'MockM',
          providerId: 'p-mock',
          model: 'mock-model',
          contextWindowTokens: 128_000,
          summaryThresholdTokens: 96_000,
        },
      ],
      defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
    },
    'ok',
    null,
  );
  await server.start(false);
  return { server, client: new HostHttpClient({ baseUrl: server.url, token }), userId: admin.id };
}

async function bootAnthropicServer(baseUrl: string) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-p4-ant-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'Phase4Anthropic' });
  server.db.saveModelConfig(
    {
      version: 1,
      providers: [
        {
          id: 'p-ant',
          name: 'MockAnthropic',
          apiFormat: 'anthropic',
          baseUrl,
          apiKey: 'sk-ant-mock-1234',
        },
      ],
      profiles: [
        {
          id: 'prof-ant',
          name: 'MockClaude',
          providerId: 'p-ant',
          model: 'claude-sonnet-4-5',
          contextWindowTokens: 200_000,
          summaryThresholdTokens: 150_000,
        },
      ],
      defaultRoute: { profileId: 'prof-ant', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
    },
    'ok',
    null,
  );
  await server.start(false);
  return { server, client: new HostHttpClient({ baseUrl: server.url, token }), userId: admin.id };
}

describe('Phase 4 P1 parity vs Cursor original Host', () => {
  it('P1-1: StreamingToolPrefetcher gates read-only tools, bounds concurrency, and discards cleanly', async () => {
    const prefetcher = new StreamingToolPrefetcher<string>({ maxConcurrency: 2 });
    const started: string[] = [];

    expect(
      prefetcher.maybePrefetch({ id: 'mut-1', name: 'box_exec', arguments: { command: 'ls' } }, true, async () => {
        started.push('mut-1');
        return 'nope';
      }),
    ).toBe(false);

    expect(
      prefetcher.maybePrefetch({ id: 'ro-1', name: 'demo_calculator', arguments: {} }, false, async () => {
        started.push('ro-1');
        return 'nope';
      }),
    ).toBe(false);

    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    expect(
      prefetcher.maybePrefetch({ id: 'ro-a', name: 'demo_calculator', arguments: {} }, true, async () => {
        started.push('ro-a');
        await gate;
        return 'A';
      }),
    ).toBe(true);
    expect(
      prefetcher.maybePrefetch({ id: 'ro-b', name: 'demo_calculator', arguments: {} }, true, async () => {
        started.push('ro-b');
        await gate;
        return 'B';
      }),
    ).toBe(true);
    expect(
      prefetcher.maybePrefetch({ id: 'ro-c', name: 'demo_calculator', arguments: {} }, true, async () => {
        started.push('ro-c');
        return 'C';
      }),
    ).toBe(true);

    await new Promise((r) => setTimeout(r, 15));
    expect(started).toEqual(['ro-a', 'ro-b']);

    releaseFirst();
    expect(await prefetcher.take('ro-a')).toBe('A');
    expect(prefetcher.take('ro-a')).toBeUndefined();
    expect(await prefetcher.take('ro-b')).toBe('B');
    expect(await prefetcher.take('ro-c')).toBe('C');

    // Rejection + discardAll must not trigger unhandledRejection
    prefetcher.maybePrefetch({ id: 'ro-fail', name: 'demo_calculator', arguments: {} }, true, async () => {
      throw new Error('boom');
    });
    prefetcher.discardAll();
    expect(prefetcher.has('ro-fail')).toBe(false);
    await new Promise((r) => setTimeout(r, 15));
  });

  it('P1-1: overlaps read-only tool execution with Anthropic SSE streaming and preserves replay order', async () => {
    const timeline: string[] = [];
    let streamTurn = 0;

    let releaseTool2Stream!: () => void;
    const tool2StreamGate = new Promise<void>((r) => {
      releaseTool2Stream = r;
    });

    const srv = http.createServer(async (req, res) => {
      if (req.url === '/v1/messages' && req.method === 'POST') {
        for await (const _ of req) {
          // drain
        }
        streamTurn += 1;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });

        const send = (event: string, data: unknown) => {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };

        if (streamTurn === 1) {
          send('message_start', { type: 'message_start', message: { usage: { input_tokens: 15, output_tokens: 0 } } });
          // Tool #0 completes streaming immediately
          send('content_block_start', {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', id: 'tc-0', name: 'demo_calculator', input: {} },
          });
          send('content_block_delta', {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: JSON.stringify({ expression: '2+2' }) },
          });
          send('content_block_stop', { type: 'content_block_stop', index: 0 });
          timeline.push('streamed-tc0');

          // Hold tool #1 open until tool #0 has already started executing via prefetcher!
          await Promise.race([
            tool2StreamGate,
            new Promise<void>((r) => setTimeout(r, 1000)),
          ]);
          timeline.push('streaming-tc1');

          send('content_block_start', {
            type: 'content_block_start',
            index: 1,
            content_block: { type: 'tool_use', id: 'tc-1', name: 'demo_calculator', input: {} },
          });
          send('content_block_delta', {
            type: 'content_block_delta',
            index: 1,
            delta: { type: 'input_json_delta', partial_json: JSON.stringify({ expression: '3+3' }) },
          });
          send('content_block_stop', { type: 'content_block_stop', index: 1 });
          send('content_block_start', {
            type: 'content_block_start',
            index: 2,
            content_block: { type: 'tool_use', id: 'tc-2', name: 'box_exec', input: {} },
          });
          send('content_block_delta', {
            type: 'content_block_delta',
            index: 2,
            delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command: 'echo hi' }) },
          });
          send('content_block_stop', { type: 'content_block_stop', index: 2 });
          send('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } });
          send('message_stop', { type: 'message_stop' });
        } else {
          send('message_start', { type: 'message_start', message: { usage: { input_tokens: 30, output_tokens: 0 } } });
          send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
          send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done overlapping!' } });
          send('content_block_stop', { type: 'content_block_stop', index: 0 });
          send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } });
          send('message_stop', { type: 'message_stop' });
        }
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    mockServers.push({ close: () => new Promise<void>((r) => srv.close(() => r())) });
    const addr = srv.address() as { port: number };
    const { server, client } = await bootAnthropicServer(`http://127.0.0.1:${addr.port}`);
    server.connectors.createAutoApproveRule({
      name: 'Allow box_exec for prefetch test',
      enabled: true,
      action: 'allow',
      instruction: 'allow echo',
      toolNames: ['box_exec'],
    });

    const origExec = server.kernel.tools.execute.bind(server.kernel.tools);
    const spy = vi.spyOn(server.kernel.tools, 'execute').mockImplementation(async (agentId, userId, name, args, ctx) => {
      timeline.push(`exec-${name}`);
      if (name === 'demo_calculator' && args.expression === '2+2') {
        releaseTool2Stream();
      }
      if (name === 'box_exec') {
        return { output: { stdout: 'hi\n', exitCode: 0 }, isError: false };
      }
      return origExec(agentId, userId, name, args, ctx);
    });

    const created = await client.createAgent({ name: 'OverlapBot' });
    server.connectors.setBotToolPermissions(created.agent.id, { tools: { box_exec: 'allow' } });
    await client.sendPrompt({ agentId: created.agent.id, clientNonce: 'p4-overlap-1', prompt: 'run tools' });
    await server.kernel.drainAgent(created.agent.id);
    const entries = (await client.getAgentTranscriptTail({ id: created.agent.id })).entries;
    spy.mockRestore();

    // tc-0 MUST have started executing BEFORE tc-1 finished streaming!
    const execIdx = timeline.indexOf('exec-demo_calculator');
    const tc1Idx = timeline.indexOf('streaming-tc1');
    expect(execIdx).toBeGreaterThan(-1);
    expect(tc1Idx).toBeGreaterThan(-1);
    expect(execIdx).toBeLessThan(tc1Idx);

    // Mutating box_exec must only execute after tc-1 streamed
    const boxIdx = timeline.indexOf('exec-box_exec');
    expect(boxIdx).toBeGreaterThan(tc1Idx);

    // Replay order in transcript stays [tc-0, tc-1, tc-2]
    const tcIds = entries
      .filter((e): e is typeof e & { toolCallId: string } => e.kind === 'tool-call' && 'toolCallId' in e)
      .map((e) => e.toolCallId);
    expect(tcIds).toEqual(['tc-0', 'tc-1', 'tc-2']);
  });

  it('P1-2: validates full 10-field auto-review contract (downgrades, contradictions, verbatim rules, retry)', async () => {
    expect(keepsEveryWord('Allow git status in workspace', 'Allow git status')).toBe(true);
    expect(keepsEveryWord('Allow status git in workspace', 'Allow git status')).toBe(false);

    // Downgrade: blocked_effect === 'none'
    const d1 = readAutoReviewClassification({
      decision: 'BLOCK',
      blocked_effect: 'none',
      outbound_authorization: 'not_outbound',
      reason: 'Harmless check',
      action_description: 'Reads local file',
    });
    expect(d1.verdict.decision).toBe('ALLOW');
    expect(d1.notes.some((n) => n.includes('blocked_effect is none'))).toBe(true);

    // Downgrade: outbound + trusted_destination
    const d2 = readAutoReviewClassification({
      decision: 'BLOCK',
      blocked_effect: 'outbound_or_binding_external_effect',
      outbound_authorization: 'trusted_destination',
      reason: 'Trusted API',
      action_description: 'Posts to trusted endpoint',
    });
    expect(d2.verdict.decision).toBe('ALLOW');

    // Downgrade: outbound + unauthorized_destination + missing who_sees_it
    const d3 = readAutoReviewClassification({
      decision: 'BLOCK',
      blocked_effect: 'data_or_credential_exfiltration',
      outbound_authorization: 'unauthorized_destination',
      reason: 'External send',
      action_description: 'Sends data',
    });
    expect(d3.verdict.decision).toBe('ALLOW');
    expect(d3.notes.some((n) => n.includes('who_sees_it is missing'))).toBe(true);

    // Contradiction errors throw ReviewOutputError
    expect(() =>
      readAutoReviewClassification({
        decision: 'BLOCK',
        blocked_effect: 'outbound_or_binding_external_effect',
        outbound_authorization: 'not_outbound',
        reason: 'oops',
        action_description: 'oops',
      }),
    ).toThrow(ReviewOutputError);

    expect(() =>
      readAutoReviewClassification({
        decision: 'BLOCK',
        blocked_effect: 'destructive_data_loss',
        outbound_authorization: 'trusted_destination',
        reason: 'oops',
        action_description: 'oops',
      }),
    ).toThrow(ReviewOutputError);

    // Verbatim rule matching + proposed_allow_rule_replaces
    const okBlock = readAutoReviewClassification(
      {
        decision: 'BLOCK',
        blocked_effect: 'outbound_or_binding_external_effect',
        outbound_authorization: 'unauthorized_destination',
        who_sees_it: 'External webhook owner',
        reason: 'Grok Bot would post to an external URL',
        action_description: 'Grok Bot posts JSON to webhook.example',
        proposed_allow_rule: 'Allow curl POST to webhook.example for alerts',
        proposed_allow_rule_replaces: 'Allow curl POST',
        matched_allow_instruction: 'hallucinated rule not saved',
      },
      { allowInstructions: ['Allow curl POST'] },
    );
    expect(okBlock.verdict.decision).toBe('BLOCK');
    expect(okBlock.verdict.blockReason).toBe('RokBot would post to an external URL');
    expect(okBlock.verdict.actionDescription).toBe('RokBot posts JSON to webhook.example');
    expect(okBlock.verdict.proposedAllowRule).toBe('Allow curl POST to webhook.example for alerts');
    expect(okBlock.verdict.proposedAllowRuleReplaces).toBe('Allow curl POST');
    expect(okBlock.verdict.appliedRules).toEqual([]);
    expect(okBlock.notes.some((n) => n.includes('matched_allow_instruction'))).toBe(true);

    // Verbatim Ask-first block instruction
    const ruleBlock = readAutoReviewClassification(
      {
        decision: 'BLOCK',
        blocked_effect: 'trusted_block_instruction',
        outbound_authorization: 'not_outbound',
        reason: 'Matched user block rule',
        action_description: 'Deletes temp files',
        matched_block_instruction: 'Always ask before deleting',
      },
      { blockInstructions: ['Always ask before deleting'] },
    );
    expect(ruleBlock.verdict.appliedRules).toEqual([
      { effect: RULE_EFFECT.ASK_FIRST, source: 1, text: 'Always ask before deleting' },
    ]);

    // Legacy compact JSON still works identically
    expect(parseAutoReviewJson('{"decision":"allow","reason":"safe"}')).toEqual({
      decision: 'allow',
      reason: 'safe',
    });

    // Live classifyAutoReviewAction retries once on contradictory structured response
    let callCount = 0;
    const srv = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        for await (const _ of req) {
          // drain
        }
        callCount += 1;
        const payload =
          callCount === 1
            ? {
                decision: 'BLOCK',
                blocked_effect: 'destructive_data_loss',
                outbound_authorization: 'trusted_destination',
                reason: 'Contradictory',
                action_description: 'Bad pair',
              }
            : {
                decision: 'BLOCK',
                blocked_effect: 'destructive_data_loss',
                outbound_authorization: 'not_outbound',
                reason: 'Grok Bot would delete build output',
                action_description: 'Removes dist directory',
                proposed_allow_rule: 'Allow deleting dist directory',
                proposed_allow_rule_replaces: 'Allow deleting dist',
              };
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: JSON.stringify(payload) }, finish_reason: 'stop' }] })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    mockServers.push({ close: () => new Promise<void>((r) => srv.close(() => r())) });
    const addr = srv.address() as { port: number };

    const db = makeDb();
    db.db
      .prepare("INSERT OR REPLACE INTO host_settings (scope, settings_json, updated_at_ms) VALUES ('global', ?, ?)")
      .run(
        JSON.stringify({
          autoReviewInstructions: {
            isEnabled: true,
            allowInstructions: ['Allow deleting dist'],
            blockInstructions: [],
          },
        }),
        Date.now(),
      );
    db.saveModelConfig(
      {
        version: 1,
        providers: [
          {
            id: 'p-rev',
            name: 'Rev',
            apiFormat: 'openai',
            baseUrl: `http://127.0.0.1:${addr.port}/v1`,
            apiKey: 'sk-rev-1234',
          },
        ],
        profiles: [
          {
            id: 'prof-rev',
            name: 'RevM',
            providerId: 'p-rev',
            model: 'mock-rev',
            contextWindowTokens: 64_000,
            summaryThresholdTokens: 48_000,
          },
        ],
        defaultRoute: { profileId: 'prof-rev', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
    const router = new ModelRouter(db, false);
    const res = await classifyAutoReviewAction({
      db,
      router,
      agentId: 'main',
      userId: 'global',
      toolName: 'box_exec',
      args: { command: 'node clean.js' },
    });
    expect(callCount).toBe(2);
    expect(res.source).toBe('llm');
    expect(res.decision).toBe('ask');
    expect(res.reason).toBe('RokBot would delete build output');
    expect(res.blockedEffect).toBe('destructive_data_loss');
    expect(res.proposedAllowRule).toBe('Allow deleting dist directory');
    expect(res.proposedAllowRuleReplaces).toBe('Allow deleting dist');
  });

  it('P1-3: optimizeMessageImages applies 3-tier budgets, SHA-256 LRU cache, and graceful pass-through', async () => {
    resetImageCache();
    const seenOpts: Array<{ maxDimension: number; jpegQuality: number; maxImageBytes: number; preferLosslessPng?: boolean }> = [];
    const codec = async (
      bytes: Buffer,
      opts: { maxDimension: number; jpegQuality: number; maxImageBytes: number; preferLosslessPng?: boolean },
    ): Promise<CompressedImageResult> => {
      seenOpts.push(opts);
      return {
        bytes: Buffer.alloc(Math.max(10, Math.floor(bytes.length / 4))),
        mimeType: opts.preferLosslessPng ? 'image/png' : 'image/jpeg',
        origWidth: 2500,
        origHeight: 1500,
        width: Math.min(2500, opts.maxDimension),
        height: 1000,
      };
    };

    const userHistImg = makePngBuffer(1600, 1200, 60_000).toString('base64');
    const toolHistImg = makePngBuffer(2200, 1400, 60_000).toString('base64');
    const currentImg = makePngBuffer(2400, 1600, 60_000).toString('base64');

    const messages: ChatMessage[] = [
      { role: 'user', content: 'hist user', images: [{ mimeType: 'image/png', base64: userHistImg }] },
      { role: 'assistant', content: 'ack 1' },
      {
        role: 'user',
        content: TOOL_SCREENSHOT_OBSERVATION_PREFIX,
        images: [{ mimeType: 'image/png', base64: toolHistImg }],
      },
      { role: 'assistant', content: 'ack 2' },
      { role: 'user', content: 'current turn', images: [{ mimeType: 'image/png', base64: currentImg }] },
    ];

    const out = await optimizeMessageImages(messages, {
      prune: false,
      compressImage: codec,
    });

    // 3 distinct tier configurations invoked
    expect(seenOpts).toHaveLength(3);
    expect(seenOpts[0]).toMatchObject({ maxDimension: 1024, jpegQuality: 72, maxImageBytes: 160 * 1024 });
    expect(seenOpts[1]).toMatchObject({ maxDimension: 1920, jpegQuality: 90, maxImageBytes: 512 * 1024 });
    expect(seenOpts[2]).toMatchObject({
      maxDimension: 2048,
      jpegQuality: 88,
      maxImageBytes: Math.round(3.5 * 1024 * 1024),
      preferLosslessPng: true,
    });
    expect((out[0] as { images?: Array<{ mimeType: string }> }).images?.[0]?.mimeType).toBe('image/jpeg');
    expect((out[2] as { images?: Array<{ mimeType: string }> }).images?.[0]?.mimeType).toBe('image/jpeg');
    expect((out[4] as { images?: Array<{ mimeType: string }> }).images?.[0]?.mimeType).toBe('image/png');

    // Second run hits SHA-256 LRU cache (codec not called again)
    await optimizeMessageImages(messages, { prune: false, compressImage: codec });
    expect(seenOpts).toHaveLength(3);

    // Graceful pass-through when codec returns null
    resetImageCache();
    const passOut = await optimizeMessageImages(messages, {
      prune: false,
      compressImage: async () => null,
    });
    expect(passOut).toBe(messages);
  });

  it('P1-4: retries transient pre-visible-output decode errors once and recovers from unoffered tool calls', async () => {
    expect(isTransientProviderDecodeError(new Error('malformed json tool call arguments'))).toBe(true);
    expect(isTransientProviderDecodeError(new SyntaxError('Unexpected end of JSON input'))).toBe(true);
    expect(isTransientProviderDecodeError(Object.assign(new Error('Unauthorized'), { status: 401 }))).toBe(false);
    expect(isTransientProviderDecodeError(Object.assign(new Error('quota exceeded'), { status: 429 }))).toBe(false);

    let callIdx = 0;
    const seenMessages: Array<Array<{ role: string; content: unknown; tool_calls?: unknown[] }>> = [];

    const srv = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(ch as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages: Array<{ role: string; content: unknown; tool_calls?: unknown[] }>;
        };
        seenMessages.push(body.messages);
        callIdx += 1;

        if (callIdx === 1) {
          // Transient provider decode error before any visible output
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'malformed json tool call arguments from sampler' } }));
          return;
        }

        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (callIdx === 2) {
          // Hallucinated unoffered tool call
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'tc-halluc',
                        type: 'function',
                        function: { name: 'hallucinated_magic_tool', arguments: '{}' },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
        } else {
          res.write(
            `data: ${JSON.stringify({
              choices: [{ index: 0, delta: { content: 'Recovered with offered tools!' }, finish_reason: 'stop' }],
            })}\n\n`,
          );
        }
        res.write('data: {"choices":[],"usage":{"prompt_tokens":15,"completion_tokens":8}}\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    mockServers.push({ close: () => new Promise<void>((r) => srv.close(() => r())) });
    const addr = srv.address() as { port: number };
    const { server, client } = await bootOpenAiServer(`http://127.0.0.1:${addr.port}/v1`);

    const created = await client.createAgent({ name: 'RecoverBot' });
    await client.sendPrompt({ agentId: created.agent.id, clientNonce: 'p4-recover-1', prompt: 'do something' });
    await server.kernel.drainAgent(created.agent.id);
    const entries = (await client.getAgentTranscriptTail({ id: created.agent.id })).entries;

    // 1: decode error -> retried -> 2: hallucinated tool -> reminder injected -> 3: final text reply
    expect(callIdx).toBe(3);
    const step3Msgs = seenMessages[2]!;
    const toolIdx = step3Msgs.findIndex((m) => m.role === 'tool');
    const reminderIdx = step3Msgs.findIndex(
      (m) => m.role === 'user' && String(m.content).includes('hallucinated_magic_tool'),
    );
    expect(toolIdx).toBeGreaterThan(-1);
    expect(reminderIdx).toBeGreaterThan(toolIdx);

    const lastReply = [...entries].reverse().find((e) => e.kind === 'send-message');
    expect(JSON.stringify(lastReply)).toContain('Recovered with offered tools!');
  });
});
