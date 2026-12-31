import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostLocalBoxClient, type BoxClientLike } from '../src/box/host-local-box.js';
import { executeToolBatch, TurnStateHandle, TurnVerificationTracker } from '../src/kernel/engine/index.js';
import { createOpenAiChatProvider } from '../src/kernel/providers/openai-chat.js';
import type { ChatMessage, StreamEvent, ToolCall } from '../src/kernel/providers/types.js';
import { ToolResultPublisher } from '../src/kernel/tool-results.js';
import type { ToolExecutionResult } from '../src/kernel/tools.js';
import { TurnDelivery } from '../src/kernel/turn-delivery.js';
import { TurnLifecycle } from '../src/kernel/turn-lifecycle.js';
import { createTurnToolBatch } from '../src/kernel/turn-tool-batch.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { upsertVaultSecret } from '../src/storage/vault.js';

const tmpDirs: string[] = [];
const servers: HostServer[] = [];
const httpServers: http.Server[] = [];

function makeTempDir(prefix = 'rokbot-w45-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeToolCall(name: string, id = `tc-${name}`, args: Record<string, unknown> = {}): ToolCall {
  return { id, name, arguments: args };
}

async function bootTestServer(opts?: {
  fetchImpl?: typeof fetch;
  forceDemoLlm?: boolean;
}) {
  const dir = makeTempDir();
  const wsDir = path.join(dir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'a.txt'), 'alpha line\n');
  const server = createHostServer({
    dataDir: dir,
    host: '127.0.0.1',
    port: 0,
    forceDemoLlm: opts?.forceDemoLlm ?? !opts?.fetchImpl,
    boxMode: 'host',
    hostBoxWorkspaceDir: wsDir,
    hostBoxWorkspaceIsolation: 'shared',
    hostBoxFullFs: false,
    ...(opts?.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
  servers.push(server);
  await server.start(false);
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  server.db.setHostSettings(admin.id, 'admin', { localToolPermission: 'always' });
  return { server, dir, wsDir, userId: admin.id };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (servers.length > 0) {
    try {
      await servers.pop()!.stop();
    } catch {
      // ignore
    }
  }
  while (httpServers.length > 0) {
    const srv = httpServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Wave 45D: streaming tool flush, KV-stable kickoff tail, no double-nudge, parallel outcome prep & local box_grep', () => {
  it('1. OpenAiChatDecoder flushes contiguous completed tool calls as soon as the next tool index starts while preserving trailing extra_content metadata', async () => {
    const enc = new TextEncoder();
    let pushChunk!: (chunk: string) => void;
    let closeStream!: () => void;

    const provider = createOpenAiChatProvider(
      { id: 'p-stream', name: 'Stream', apiFormat: 'openai', baseUrl: 'https://stream.invalid/v1', apiKey: 'sk-test' },
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              pushChunk = (s: string) => controller.enqueue(enc.encode(s));
              closeStream = () => controller.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
    );

    const emitted: StreamEvent[] = [];
    const donePromise = (async () => {
      for await (const ev of provider.stream({
        model: 'gpt-5',
        messages: [{ role: 'user', content: 'read files' }],
      })) {
        emitted.push(ev);
      }
    })();

    await Promise.resolve();

    // Partial nested JSON object MUST NOT prematurely flush
    pushChunk(
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c0","type":"function","function":{"name":"box_read_file","arguments":"{\\"opts\\":{\\"x\\":1}"}}]}}]}\n\n',
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(emitted.filter((e) => e.type === 'tool-call')).toHaveLength(0);

    // Starting index 1 immediately flushes completed index 0 BEFORE finish_reason, while keeping index 1 held for any trailing extra_content
    pushChunk(
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"}"}},{"index":1,"id":"c1","type":"function","function":{"name":"box_list_files","arguments":"{\\"path\\":\\".\\"}"}}]}}]}\n\n',
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(emitted.filter((e) => e.type === 'tool-call')).toEqual([
      {
        type: 'tool-call',
        call: { id: 'c0', name: 'box_read_file', arguments: { opts: { x: 1 } } },
      },
    ]);
    expect(emitted.some((e) => e.type === 'done')).toBe(false);

    pushChunk('data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    pushChunk('data: [DONE]\n\n');
    closeStream();
    await donePromise;

    const toolCalls = emitted.filter((e): e is Extract<StreamEvent, { type: 'tool-call' }> => e.type === 'tool-call');
    expect(toolCalls.map((e) => e.call)).toEqual([
      { id: 'c0', name: 'box_read_file', arguments: { opts: { x: 1 } } },
      { id: 'c1', name: 'box_list_files', arguments: { path: '.' } },
    ]);

    // Gemini-compat (no index) trailing whitespace delta after early flush does not create invalid-name phantom call
    const gemSse = [
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ id: 'g1', function: { name: 'box_read_file', arguments: '{"path":"a.txt"}' } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ function: { arguments: '   ' } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');
    const gemProvider = createOpenAiChatProvider(
      { id: 'gem', name: 'Gem', apiFormat: 'openai', baseUrl: 'https://gem.invalid/v1', apiKey: 'sk-test' },
      async () => new Response(gemSse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    );
    const gemEvents: StreamEvent[] = [];
    for await (const ev of gemProvider.stream({ model: 'gemini-2.5-pro', messages: [{ role: 'user', content: 'hi' }] })) {
      gemEvents.push(ev);
    }
    expect(gemEvents.filter((e) => e.type === 'tool-call')).toEqual([
      { type: 'tool-call', call: { id: 'g1', name: 'box_read_file', arguments: { path: 'a.txt' } } },
    ]);
  });

  it('2. Step-0 kickoff reinforcement inserts only right before the final user message without splicing into prior turns, preserving KV prefix across turns', async () => {
    const requests: Array<{ messages: Array<{ role: string; content: unknown; tool_calls?: unknown[] }> }> = [];
    const endpoint = 'https://provider.invalid/v1';
    const { server, userId } = await bootTestServer({
      forceDemoLlm: false,
      fetchImpl: async (url, init) => {
        if (String(url) !== endpoint + '/chat/completions') return new Response('', { status: 404 });
        const body = JSON.parse(String(init?.body));
        const idx = requests.length;
        requests.push(body);
        const toolStep = (name: string, args: Record<string, unknown>, id: string) => ({
          tool_calls: [{ id, type: 'function', index: 0, function: { name, arguments: JSON.stringify(args) } }],
        });
        let delta: Record<string, unknown>;
        if (idx === 0) delta = toolStep('box_read_file', { path: 'a.txt' }, 'r1');
        else if (idx === 1) delta = { content: 'Done 1.' };
        else if (idx === 2) delta = toolStep('box_read_file', { path: 'a.txt' }, 'r2');
        else if (idx === 3) delta = { content: 'Done 2.' };
        else delta = { content: 'Done 3.' };
        const frame = {
          choices: [{ delta, finish_reason: 'tool_calls' in delta ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 4000, completion_tokens: 15, prompt_cache_hit_tokens: idx === 0 ? 0 : 3800 },
        };
        return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });
    server.db.saveMemoryConfig({ enabled: false });
    server.router.updateConfig({
      version: 1,
      providers: [{ id: 'p', apiFormat: 'openai', baseUrl: endpoint, apiKey: 'placeholder' }],
      profiles: [{ id: 'task', providerId: 'p', model: 'test-model' }],
      defaultRoute: { profileId: 'task' },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    });
    server.connectors.setBotToolPermissions('main', {
      defaultLevel: 'deny',
      tools: { box_read_file: 'allow' },
    });

    const ask = async (prompt: string) => {
      server.kernel.sendPrompt({ agentId: 'main', userId, prompt, clientNonce: prompt });
      await server.kernel.drainAgent('main');
    };

    // Turn 1 & Turn 2: two silent tool turns to trigger detectRecentSilentToolContagion on Turn 3
    await ask('Read a first time.');
    await ask('Read a second time.');
    const turn2Req = requests[3]!;

    // Turn 3: kickoff reinforcement is inserted right before the new user prompt (keeping prior Turn 1+2 KV prefix unchanged and user prompt last)
    await ask('Summarize alpha.');
    const turn3Req = requests[4]!;
    expect(String(turn3Req.messages.at(-1)?.content)).toContain('Summarize alpha.');
    expect(String(turn3Req.messages.at(-2)?.content)).toContain('Interactive user turn (not a silent routine).');

    // Historical prefix before Turn 3's reminder + user message matches Turn 2 + Turn 2 reply? Turn 2's messages up to its user/reply are preserved before Turn 3!
    expect(turn3Req.messages.slice(0, turn2Req.messages.length)).toEqual(turn2Req.messages);

    // Turn 4: Turn 3's messages remain an exact prefix of Turn 4 (planContext skips reminder cleanly without busting cache)
    await ask('Anything else?');
    const turn4Req = requests[5]!;
    expect(turn4Req.messages.slice(0, turn3Req.messages.length)).toEqual(turn3Req.messages);
  });

  it('3. TurnDelivery.remindProgress avoids double-nudging on Step 0/1 when inFlightKickoffSent is true, and reserves nudges for Step 2+', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T12:00:00.000Z'));

    // With inFlightKickoffSent = true, Step 0 and Step 1 must NOT fire an extra level-0 nudge (even after >=3s or long-task tool)
    const tdWithKickoff = new TurnDelivery({} as never, 'main', false);
    tdWithKickoff.recordInFlightKickoff();
    const kickNudges: ChatMessage[] = [];
    const ts = new TurnStateHandle({ maxSteps: 20 });

    vi.advanceTimersByTime(4_000);
    ts.stepIndex = 0;
    tdWithKickoff.remindProgress(
      [makeToolCall('WebSearch')],
      ts,
      undefined,
      () => false,
      (m) => kickNudges.push(m),
      'Check status',
    );
    expect(kickNudges).toHaveLength(0);

    ts.stepIndex = 1;
    tdWithKickoff.remindProgress(
      [makeToolCall('box_exec')],
      ts,
      undefined,
      () => false,
      (m) => kickNudges.push(m),
      'Check status',
    );
    expect(kickNudges).toHaveLength(0);

    // Multi-step silence persisting to Step 2+ triggers the level-0 nudge
    ts.stepIndex = 2;
    tdWithKickoff.remindProgress(
      [makeToolCall('box_exec')],
      ts,
      undefined,
      () => false,
      (m) => kickNudges.push(m),
      'Check status',
    );
    expect(kickNudges).toHaveLength(1);
    expect(String(kickNudges[0]!.content)).toContain('longer task without any user-visible reply');

    // Without inFlightKickoffSent, Step 0 >= 3s and Step 1 still fire normally
    const tdNoKickoff = new TurnDelivery({} as never, 'main', false);
    const noKickNudges: ChatMessage[] = [];
    vi.advanceTimersByTime(3_500);
    ts.stepIndex = 0;
    tdNoKickoff.remindProgress(
      [makeToolCall('box_exec')],
      ts,
      undefined,
      () => false,
      (m) => noKickNudges.push(m),
      'Check status',
    );
    expect(noKickNudges).toHaveLength(1);
  });

  it('4. executeToolBatch and createTurnToolBatch run async per-tool outcome prep concurrently before slow siblings finish while committing in strict replay order', async () => {
    // 4a. Unit check on executeToolBatch: fast tool #1 runs prepareOutcome before slow tool #0 finishes,
    // while onOutcome still commits strictly in [0, 1] order.
    const timeline: string[] = [];
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => {
      releaseSlow = r;
    });
    let prep1Done!: () => void;
    const prep1DonePromise = new Promise<void>((r) => {
      prep1Done = r;
    });

    const batchPromise = executeToolBatch<string>(
      [makeToolCall('box_read_file', 'tc-0'), makeToolCall('box_read_file', 'tc-1')],
      {
        maxConcurrency: 4,
        executeOne: async (tc, index) => {
          timeline.push(`exec:start:${tc.id}`);
          if (tc.id === 'tc-0') await slowGate;
          timeline.push(`exec:end:${tc.id}`);
          return {
            status: 'completed',
            outcome: { toolCall: tc, index, result: `raw:${tc.id}`, isError: false, classification: 'none' },
          };
        },
        prepareOutcome: async (outcome) => {
          timeline.push(`prep:${outcome.toolCall.id}`);
          if (outcome.toolCall.id === 'tc-1') prep1Done();
        },
        onOutcome: async (outcome) => {
          timeline.push(`commit:${outcome.toolCall.id}`);
        },
      },
    );

    await prep1DonePromise;
    expect(timeline).toContain('prep:tc-1');
    expect(timeline).not.toContain('exec:end:tc-0');
    expect(timeline.some((e) => e.startsWith('commit:'))).toBe(false);

    releaseSlow();
    await batchPromise;
    expect(timeline.filter((e) => e.startsWith('commit:'))).toEqual(['commit:tc-0', 'commit:tc-1']);

    // 4b. Integration check on createTurnToolBatch: fast tool #1 runs prewarmHeicForToolResult + compressToolResult
    // concurrently while slow tool #0 is still executing, yet messages and transcript commit in [tc-slow, tc-fast] order.
    const { server, userId } = await bootTestServer();
    const conv = server.db.getAgentRecord('main')!;
    server.db.updateAgentFields(conv.id, { isRunning: true });

    const events: string[] = [];
    let releaseSlowTool!: () => void;
    const slowToolGate = new Promise<void>((r) => {
      releaseSlowTool = r;
    });
    let fastCompressStarted!: () => void;
    const fastCompressStartedPromise = new Promise<void>((r) => {
      fastCompressStarted = r;
    });

    const toolCalls: ToolCall[] = [
      makeToolCall('box_read_file', 'tc-slow', { path: 'a.txt' }),
      makeToolCall('box_read_file', 'tc-fast', { path: 'b.txt' }),
    ];
    const messages: ChatMessage[] = [
      { role: 'user', content: 'Read two files' },
      { role: 'assistant', content: '', toolCalls },
    ];
    const bigPayload = 'Z'.repeat(80 * 1024);
    const turns = new TurnLifecycle();

    await turns.enqueue(
      conv.id,
      async (turn) => {
        const batch = createTurnToolBatch(
          {
            db: server.db,
            bus: server.bus,
            router: server.router,
            boxManager: server.boxManager,
            connectors: server.connectors,
            approvals: { emitApprovalRequest: vi.fn() } as never,
            pendingBatches: { park: vi.fn() } as never,
            autoReviewCache: new Map(),
            toolJournal: server.kernel.toolJournal,
            turnSteer: server.kernel.turnSteer,
            history: server.kernel.history,
            pendingWorkLedger: { updateTurnProgress: () => {} } as never,
            results: new ToolResultPublisher({ db: server.db, bus: server.bus, boxManager: server.boxManager }),
            publishToolArtifacts: async (_cid, _uid, _rid, execRes) => {
              events.push(`publish:${(execRes.output as { id?: string }).id}`);
            },
            prewarmHeicForToolResult: async (execRes) => {
              events.push(`prewarm:${(execRes.output as { id?: string }).id}`);
            },
            compressToolResult: async ({ text }) => {
              events.push(`compress:len=${text.length}`);
              fastCompressStarted();
              return 'compressed-summary';
            },
            collectVisionFrames: () => [],
            toolSpills: server.kernel.toolSpills,
            workingState: { observeToolOutcome: () => {} } as never,
            summaries: {} as never,
          },
          {
            conversation: conv,
            speaker: conv,
            userId,
            requestId: 'req-w45-parallel-prep',
            isGroup: false,
            turn,
            stepSignal: new AbortController().signal,
            turnState: new TurnStateHandle({ maxSteps: 8 }),
            steerHandle: null,
            turnTaskIntent: 'Read two files',
            toolCallCount: 2,
            messages,
            toolCalls,
            stepTools: {
              isReadOnly: () => true,
              checkAutoReview: () => ({ required: false, blocked: false, approvalType: '', actionSignature: '' }),
              read: async (tc: ToolCall): Promise<ToolExecutionResult> => {
                if (tc.id === 'tc-slow') {
                  await slowToolGate;
                  events.push('read:tc-slow');
                  return { output: { id: 'tc-slow', ok: true }, isError: false };
                }
                events.push('read:tc-fast');
                return { output: { id: 'tc-fast', data: bigPayload }, isError: false };
              },
              executeApproved: async () => ({ output: { ok: true }, isError: false }),
              discardAll: () => {},
            } as never,
            timeoutSuspension: { suspend: () => () => {} } as never,
            delivery: new TurnDelivery(turns, conv.id, false),
            verificationTracker: new TurnVerificationTracker(),
          },
        );

        const runPromise = batch.run();
        await fastCompressStartedPromise;
        // tc-fast's prewarm + compress MUST already have started BEFORE tc-slow finishes!
        expect(events).toContain('prewarm:tc-fast');
        expect(events.some((e) => e.startsWith('compress:'))).toBe(true);
        expect(events).not.toContain('read:tc-slow');
        expect(events.some((e) => e.startsWith('publish:'))).toBe(false);

        releaseSlowTool();
        await runPromise;
        batch.dispose();
      },
      () => {},
    );

    expect(events.filter((e) => e.startsWith('publish:'))).toEqual(['publish:tc-slow', 'publish:tc-fast']);
    const toolMsgs = messages.filter((m): m is Extract<ChatMessage, { role: 'tool' }> => m.role === 'tool');
    expect(toolMsgs.map((m) => m.toolCallId)).toEqual(['tc-slow', 'tc-fast']);
    expect(String(toolMsgs[1]!.content)).toContain('compressed-summary');
  });

  it('5. box_grep uses in-process local fast path respecting .gitignore, symlinks, vault secrets & maxResults, falling back cleanly for unsupported syntax or remote boxes', async () => {
    const { server, wsDir, dir, userId } = await bootTestServer();

    const secretToken = 'rokbot-w45-secret-needle-12345';
    upsertVaultSecret(server.db, {
      userId,
      name: 'W45_SECRET',
      value: secretToken,
      scope: 'agent',
      agentId: 'main',
      envVarName: 'W45_SECRET',
    });

    // Workspace layout: .gitignore with negation & subdir rule, ignored dirs, binary file, symlink escape, secret file
    fs.writeFileSync(path.join(wsDir, '.gitignore'), '*.log\n!keep.log\nignored_dir/\nsrc/generated/\n');
    fs.writeFileSync(path.join(wsDir, 'skip.log'), 'NEEDLE in skip.log\n');
    fs.writeFileSync(path.join(wsDir, 'keep.log'), 'NEEDLE in keep.log\n');
    fs.mkdirSync(path.join(wsDir, 'ignored_dir'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'ignored_dir', 'hit.ts'), 'NEEDLE in ignored_dir\n');
    fs.mkdirSync(path.join(wsDir, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'node_modules', 'pkg', 'index.js'), 'NEEDLE in node_modules\n');
    fs.mkdirSync(path.join(wsDir, 'src', 'generated'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'src', 'generated', 'gen.ts'), 'NEEDLE in generated\n');
    fs.writeFileSync(path.join(wsDir, 'src', 'app.ts'), `const line1 = "before";\nconst hit = "NEEDLE ${secretToken}";\nconst line3 = "after";\n`);
    fs.writeFileSync(path.join(wsDir, 'src', 'other.js'), 'needle lowercase\n');
    fs.writeFileSync(path.join(wsDir, 'src', 'bin.dat'), Buffer.from([0x4e, 0x45, 0x45, 0x00, 0x4e, 0x45, 0x45, 0x44, 0x4c, 0x45]));
    fs.writeFileSync(path.join(wsDir, '.env'), 'SECRET=NEEDLE\n');

    const outsideFile = path.join(dir, 'outside-secret.txt');
    fs.writeFileSync(outsideFile, 'NEEDLE outside jail\n');
    try {
      fs.symlinkSync(outsideFile, path.join(wsDir, 'escape-link.txt'));
    } catch {
      // ignore if symlinks disallowed
    }

    const execSpy = vi.spyOn(HostLocalBoxClient.prototype, 'exec');

    // (a) Standard workspace grep runs strictly in-process (zero exec calls), respects .gitignore + !negation + skip dirs + symlinks + binary + scrubs secrets
    const res = await server.kernel.tools.execute('main', userId, 'box_grep', {
      pattern: 'NEEDLE',
      path: '/workspace',
    });
    expect(execSpy).not.toHaveBeenCalled();
    expect(res.isError).toBeFalsy();
    const out = res.output as { ok: boolean; matches: string[]; truncated: boolean };
    expect(out.ok).toBe(true);
    expect(out.truncated).toBe(false);
    expect(out.matches).toHaveLength(2);
    expect(out.matches.some((m) => m.includes('keep.log') && m.includes('NEEDLE in keep.log'))).toBe(true);
    expect(out.matches.some((m) => m.includes('app.ts') && m.includes('[REDACTED_SECRET]') && !m.includes(secretToken))).toBe(true);
    expect(JSON.stringify(out.matches)).not.toMatch(/skip\.log|ignored_dir|node_modules|generated|bin\.dat|escape-link|\.env|outside jail/);

    // (b) Subdirectory search inherits ancestor workspace .gitignore (`src/generated/` excluded when searching `/workspace/src`)
    const subRes = await server.kernel.tools.execute('main', userId, 'box_grep', {
      pattern: 'needle',
      path: '/workspace/src',
      caseInsensitive: true,
      glob: '*.{ts,js}',
    });
    expect(execSpy).not.toHaveBeenCalled();
    const subOut = subRes.output as { matches: string[] };
    expect(subOut.matches).toHaveLength(2);
    expect(subOut.matches.some((m) => m.includes('app.ts'))).toBe(true);
    expect(subOut.matches.some((m) => m.includes('other.js'))).toBe(true);
    expect(JSON.stringify(subOut.matches)).not.toContain('generated');

    // (c) contextLines + single-file path
    const ctxRes = await server.kernel.tools.execute('main', userId, 'box_grep', {
      pattern: 'NEEDLE',
      path: 'src/app.ts',
      contextLines: 1,
    });
    expect(execSpy).not.toHaveBeenCalled();
    const ctxMatches = (ctxRes.output as { matches: string[] }).matches;
    expect(ctxMatches).toHaveLength(3);
    expect(ctxMatches[0]).toContain('-1-const line1');
    expect(ctxMatches[1]).toContain(':2:const hit');
    expect(ctxMatches[2]).toContain('-3-const line3');

    // (d) Early stop once maxResults is reached
    const manyLines = Array.from({ length: 50 }, (_, i) => `MATCH_ROW_${i}`).join('\n') + '\n';
    fs.writeFileSync(path.join(wsDir, 'many.txt'), manyLines);
    const maxRes = await server.kernel.tools.execute('main', userId, 'box_grep', {
      pattern: 'MATCH_ROW_',
      path: '/workspace',
      maxResults: 5,
    });
    expect(execSpy).not.toHaveBeenCalled();
    const maxOut = maxRes.output as { matches: string[]; truncated: boolean };
    expect(maxOut.matches).toHaveLength(5);
    expect(maxOut.truncated).toBe(true);

    // (e) Unsupported POSIX bracket class falls back cleanly to client.exec
    execSpy.mockResolvedValueOnce({
      id: 'posix-fallback',
      stdout: `${path.join(wsDir, 'src', 'app.ts')}:1:const line1 = "before";\n`,
      stderr: '',
      stdoutBase64: false,
      stderrBase64: false,
      exitCode: 0,
      signal: null,
      timedOut: false,
      cancelled: false,
      truncated: false,
      durationMs: 1,
    });
    const posixRes = await server.kernel.tools.execute('main', userId, 'box_grep', {
      pattern: 'line[[:digit:]]',
      path: '/workspace',
    });
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect((posixRes.output as { matches: string[] }).matches).toHaveLength(1);

    // (f) Remote (non-HostLocalBoxClient) box falls back cleanly to client.exec
    const remoteExec = vi.fn(async () => ({
      id: 'remote-1',
      stdout: '/workspace/remote.ts:1:NEEDLE\n',
      stderr: '',
      stdoutBase64: false,
      stderrBase64: false,
      exitCode: 0,
      signal: null,
      timedOut: false,
      cancelled: false,
      truncated: false,
      durationMs: 1,
    }));
    vi.spyOn(server.kernel.tools, 'withBoxClientRetry').mockImplementationOnce(async (_a, _u, fn) => ({
      missing: false,
      value: await fn({ exec: remoteExec } as unknown as BoxClientLike),
    }));
    const remoteRes = await server.kernel.tools.execute('main', userId, 'box_grep', {
      pattern: 'NEEDLE',
      path: '/workspace',
    });
    expect(remoteExec).toHaveBeenCalledTimes(1);
    expect((remoteRes.output as { matches: string[] }).matches).toEqual(['/workspace/remote.ts:1:NEEDLE']);
  });
});
