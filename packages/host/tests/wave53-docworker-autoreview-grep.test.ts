import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { computeBoxAttachmentPath } from '../src/kernel/attachment-paths.js';
import { ToolExecutionJournal } from '../src/kernel/engine/tool-journal.js';
import { createStepTools } from '../src/kernel/turn-step-tools.js';
import { AUTO_REVIEW_LLM_FILE_TOOLS, createTurnToolBatch } from '../src/kernel/turn-tool-batch.js';
import { analyzeLocalGrepRegexSafety } from '../src/kernel/tools/exec-box-cua.js';
import { execContentSubagentsTool } from '../src/kernel/tools/exec-content-subagents.js';
import type { ToolRunnerAccess } from '../src/kernel/tools/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { resolveDocExtractWorkerSpec } from '../src/util/doc-extract.js';
import { buildZipBuffer } from '../src/util/zip.js';

const HOST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(HOST_DIR, '../..');

function makeDocxWithSize(label: string, payloadBytes: number): Buffer {
  const docXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/main"><w:body><w:p><w:r><w:t>${label}</w:t></w:r></w:p></w:body></w:document>`;
  return buildZipBuffer([
    { name: 'word/document.xml', data: docXml },
    ...(payloadBytes > 0 ? [{ name: 'word/media/payload.bin', data: crypto.randomBytes(payloadBytes) }] : []),
  ]);
}

function startMockOpenAi(
  handler: (
    callIndex: number,
    body: { messages?: Array<{ role?: string; content?: string }> },
  ) => {
    content?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  },
  httpServers: http.Server[],
): Promise<string> {
  let count = 0;
  return new Promise<string>((resolve) => {
    const srv = http.createServer(async (req, res) => {
      if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
        res.writeHead(404);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      let parsedBody: { messages?: Array<{ role?: string; content?: string }> } = {};
      try {
        parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof parsedBody;
      } catch {
        parsedBody = {};
      }
      const reply = handler(++count, parsedBody);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      if (reply.toolCalls) {
        for (const [i, tc] of reply.toolCalls.entries()) {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: i,
                        id: tc.id,
                        type: 'function',
                        function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
        }
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
      } else {
        res.write(
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: { content: reply.content ?? 'ok' }, finish_reason: 'stop' }],
          })}\n\n`,
        );
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
    httpServers.push(srv);
    srv.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(srv.address() as { port: number }).port}/v1`));
  });
}

async function waitFor<T>(read: () => T, done: (value: T) => boolean, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting; last value: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('Wave 53-H1: doc-extract worker bundle, box_apply_patch auto-review, deny parkedBatch, safe alternation grep, ListAttachments & doc_extract_text abort', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function bootServer(opts?: { boxMode?: 'host' | 'none'; mockOpenAiUrl?: string }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w53-'));
    const wsDir = path.join(dir, 'workspace');
    fs.mkdirSync(wsDir, { recursive: true });
    const server: HostServer = createHostServer({
      dataDir: dir,
      port: 0,
      forceDemoLlm: !opts?.mockOpenAiUrl,
      boxMode: opts?.boxMode ?? 'host',
      hostBoxWorkspaceDir: wsDir,
      hostBoxGuiEnabled: false,
    });
    cleanups.push(async () => {
      await server.stop().catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'Test' });
    if (opts?.mockOpenAiUrl) {
      server.db.saveModelConfig(
        {
          version: 1,
          providers: [
            { id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: opts.mockOpenAiUrl, apiKey: 'sk-mock-1234' },
          ],
          profiles: [
            {
              id: 'prof-mock',
              name: 'MockM',
              providerId: 'p-mock',
              model: 'mock-model',
              contextWindowTokens: 200_000,
              summaryThresholdTokens: 150_000,
            },
          ],
          defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
          botRoutes: {},
          scenarioRoutes: {},
        },
        'ok',
        null,
      );
    }
    await server.start(false);
    return { server, admin, token, dir, wsDir };
  }

  it('P0-1: dist/doc-extract-worker.mjs is emitted, resolved alongside cli.standalone.mjs, packaged in standalone Host tar, and executes in Worker without running cli main', async () => {
    const cliStandalone = path.join(HOST_DIR, 'dist', 'cli.standalone.mjs');
    const docWorker = path.join(HOST_DIR, 'dist', 'doc-extract-worker.mjs');
    expect(fs.existsSync(cliStandalone)).toBe(true);
    expect(fs.existsSync(docWorker)).toBe(true);

    // 1. resolveDocExtractWorkerSpec resolves doc-extract-worker.mjs alongside cli.standalone.mjs
    const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w53-standalone-'));
    cleanups.push(() => fs.rmSync(stageDir, { recursive: true, force: true }));
    const standaloneDist = path.join(stageDir, 'standalone', 'dist');
    fs.mkdirSync(standaloneDist, { recursive: true });
    fs.copyFileSync(cliStandalone, path.join(standaloneDist, 'cli.standalone.mjs'));
    fs.copyFileSync(docWorker, path.join(standaloneDist, 'doc-extract-worker.mjs'));

    const resolvedSpec = await resolveDocExtractWorkerSpec(path.join(standaloneDist, 'cli.standalone.mjs'));
    expect(resolvedSpec).toEqual({
      type: 'file',
      filePath: path.join(standaloneDist, 'doc-extract-worker.mjs'),
    });

    // 2. Spawning the real built dist/doc-extract-worker.mjs extracts >256 KiB .docx inside Worker
    const largeDocx = makeDocxWithSize('Wave53 Standalone Worker Payload', 280 * 1024);
    const workerResult = await new Promise<{ ok?: boolean; result?: { kind: string; text: string } }>((resolve, reject) => {
      const w = new Worker(path.join(standaloneDist, 'doc-extract-worker.mjs'), {
        workerData: {
          __rokbotDocExtractWorker: true,
          buf: largeDocx,
          filenameOrMime: 'standalone-worker.docx',
          maxChars: 4096,
        },
      });
      w.once('message', resolve);
      w.once('error', reject);
    });
    expect(workerResult.ok).toBe(true);
    expect(workerResult.result?.kind).toBe('text');
    expect(workerResult.result?.text).toContain('Wave53 Standalone Worker Payload');

    // 3. cli.standalone.mjs imported in a non-main Worker thread does not boot the Host CLI server
    const cliWorkerExit = await new Promise<number>((resolve, reject) => {
      const w = new Worker(cliStandalone);
      w.once('error', reject);
      w.once('exit', resolve);
    });
    expect(cliWorkerExit).toBe(0);

    // 4. packageStandaloneHostTar includes dist/doc-extract-worker.mjs alongside dist/cli.standalone.mjs
    const publishMod = await import(path.join(REPO_ROOT, 'scripts', 'publish-cf-release.mjs'));
    const outTar = path.join(stageDir, 'host-standalone.tar.gz');
    const pkgOut = publishMod.packageStandaloneHostTar({
      hostDir: HOST_DIR,
      hostVersion: '0.3.13-test',
      stageDir: path.join(stageDir, 'pkg-stage'),
      outTarPath: outTar,
    });
    const tarListing = execFileSync('tar', ['-tzf', pkgOut.tarPath], { encoding: 'utf8' });
    expect(tarListing).toContain('rokbot-host-v0.3.13-test/dist/cli.standalone.mjs');
    expect(tarListing).toContain('rokbot-host-v0.3.13-test/dist/doc-extract-worker.mjs');
  }, 20_000);

  it('P0-2: box_apply_patch is covered by AUTO_REVIEW_LLM_FILE_TOOLS, mightRequireAutoReviewPause, and turn-tool-batch LLM auto-review', async () => {
    expect(AUTO_REVIEW_LLM_FILE_TOOLS.has('box_apply_patch')).toBe(true);
    expect(AUTO_REVIEW_LLM_FILE_TOOLS.has('box_write_file')).toBe(true);
    expect(AUTO_REVIEW_LLM_FILE_TOOLS.has('box_edit_file')).toBe(true);
    expect(AUTO_REVIEW_LLM_FILE_TOOLS.has('box_apply_edits')).toBe(true);

    const httpServers: http.Server[] = [];
    cleanups.push(() => Promise.all(httpServers.map((s) => new Promise<void>((r) => s.close(() => r())))));

    let llmReviewCalls = 0;
    const mockUrl = await startMockOpenAi((_idx, body) => {
      const promptText = JSON.stringify(body.messages ?? []);
      if (promptText.includes('Fast safety gate for tool execution')) {
        return { content: 'NEED_LLM_REVIEW' };
      }
      if (promptText.includes('box_apply_patch') || promptText.includes('Block all patch writes')) {
        llmReviewCalls += 1;
        return {
          content: JSON.stringify({
            decision: 'BLOCK',
            reason: 'Matched block rule for box_apply_patch',
            blocked_effect: 'destructive_data_loss',
            outbound_authorization: 'not_outbound',
            action_description: 'Apply patch to workspace file',
            proposed_allow_rule: 'Allow patching a.txt',
          }),
        };
      }
      return { content: 'ok' };
    }, httpServers);

    const { server, admin, wsDir } = await bootServer({ boxMode: 'host', mockOpenAiUrl: mockUrl });
    server.db.setHostSettings(admin.id, 'admin', {
      localToolPermission: 'always',
      autoReviewInstructions: {
        isEnabled: true,
        allowInstructions: [],
        blockInstructions: ['Block all patch writes'],
      },
    });
    fs.writeFileSync(path.join(wsDir, 'a.txt'), 'hello\n', 'utf8');
    fs.writeFileSync(path.join(wsDir, 'b.txt'), 'world\n', 'utf8');

    const mainAgent = server.db.getAgentRecord('main')!;
    const realStepTools = createStepTools(server.kernel.tools, {
      speaker: mainAgent,
      userId: admin.id,
      convId: 'main',
      requestId: 'req-w53-patch-conc',
      offeredTools: [],
      offeredToolNames: new Set(['box_apply_patch']),
      modelSupportsVision: false,
      stepSignal: new AbortController().signal,
    });

    let inFlight = 0;
    let maxConcurrent = 0;
    const spyStepTools = {
      ...realStepTools,
      executeApproved: async () => {
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        await new Promise((r) => setTimeout(r, 20));
        inFlight -= 1;
        return { output: { ok: true } };
      },
    };

    const batch = createTurnToolBatch(
      {
        boxManager: server.boxManager,
        connectors: server.connectors,
        router: server.router,
        autoReviewCache: new Map(),
        toolJournal: new ToolExecutionJournal(server.db),
        turnSteer: { setActiveTool: () => {}, clearActiveTool: () => {} } as never,
        history: { activateDeferredTools: () => {} } as never,
        pendingWorkLedger: { shuttingDown: false, updateTurnProgress: () => {} } as never,
        results: { publishToolArtifacts: async () => {}, closeInterruptedCall: () => {} } as never,
        publishToolArtifacts: async () => {},
        collectVisionFrames: () => [],
        toolSpills: server.kernel.toolSpills,
        workingState: { observeToolOutcome: () => {} } as never,
        db: server.db,
        bus: server.bus,
        push: undefined,
        approvalExpiry: { schedule: () => {} } as never,
        pendingBatches: { set: () => {} } as never,
        syncActiveProgress: () => {},
        tools: server.kernel.tools,
        voiceActivity: { isActive: () => false } as never,
        onApprovalResolved: () => {},
      } as never,
      {
        conversation: mainAgent,
        speaker: mainAgent,
        requestId: 'req-w53-patch-conc',
        userId: admin.id,
        turn: {
          signal: new AbortController().signal,
          assertLive: () => {},
          waitForTools: (_s: AbortSignal, fn: () => Promise<unknown>) => fn(),
        } as never,
        stepSignal: new AbortController().signal,
        turnState: { stepIndex: 0 } as never,
        steerHandle: null,
        turnTaskIntent: 'test',
        toolCallCount: 2,
        messages: [],
        toolCalls: [
          {
            id: 'patch-1',
            name: 'box_apply_patch',
            arguments: { patch: '*** Begin Patch\n*** Update File: a.txt\n@@\n-hello\n+hi\n*** End Patch' },
          },
          {
            id: 'patch-2',
            name: 'box_apply_patch',
            arguments: { patch: '*** Begin Patch\n*** Update File: b.txt\n@@\n-world\n+earth\n*** End Patch' },
          },
        ],
        stepTools: spyStepTools as never,
        timeoutSuspension: { suspend: () => () => {} } as never,
        delivery: { recordToolResult: () => {} } as never,
        verificationTracker: { recordToolCall: () => {} } as never,
      },
    );

    const outcome = await batch.run();
    expect(maxConcurrent).toBeLessThanOrEqual(1);
    expect(llmReviewCalls).toBeGreaterThanOrEqual(1);
    expect(outcome).toMatchObject({
      paused: true,
      kind: 'approval',
      pausedToolCall: { id: 'patch-1', name: 'box_apply_patch' },
    });
  });

  it('P1-7: ApprovalCoordinator.resumeApproval with decision="deny" emits balanced synthetic skipped tool-call/result entries for parkedBatch.remainingCalls', async () => {
    const httpServers: http.Server[] = [];
    cleanups.push(() => Promise.all(httpServers.map((s) => new Promise<void>((r) => s.close(() => r())))));

    const capturedBodies: Array<{ messages?: Array<{ role?: string; content?: string; tool_call_id?: string }> }> = [];
    const mockUrl = await startMockOpenAi((callIndex, body) => {
      capturedBodies.push(body);
      if (callIndex === 1) {
        return {
          toolCalls: [
            { id: 'tc-deny-1', name: 'box_exec', arguments: { command: 'echo dangerous' } },
            { id: 'tc-deny-2', name: 'box_write_file', arguments: { path: 'sibling.txt', content: 'after' } },
          ],
        };
      }
      return { content: 'acknowledged denial' };
    }, httpServers);

    const { server, admin, token, wsDir } = await bootServer({ boxMode: 'host', mockOpenAiUrl: mockUrl });
    server.db.setHostSettings(admin.id, 'admin', { localToolPermission: 'ask' });

    const client = new HostHttpClient({ baseUrl: server.url, token });
    await client.sendPrompt({ agentId: 'main', clientNonce: 'w53-deny-parked', prompt: 'Run command then write file' });

    const row = await waitFor(
      () =>
        server.db.db
          .prepare("SELECT entry_id FROM approvals WHERE status = 'pending'")
          .get() as { entry_id: string } | undefined,
      (v) => v !== undefined,
    );

    await server.kernel.resolveApproval({ agentId: 'main', entryId: row!.entry_id, decision: 'deny' });
    await server.kernel.drainAgent('main');
    await waitFor(() => capturedBodies.length, (len) => len >= 2);

    const entries = server.db.getTranscriptTail('main', undefined, 100).entries;
    const tc1 = entries.find((e) => e.kind === 'tool-call' && e.toolCallId === 'tc-deny-1');
    const tr1 = entries.find((e) => e.kind === 'tool-result' && e.toolCallId === 'tc-deny-1');
    const tc2 = entries.find((e) => e.kind === 'tool-call' && e.toolCallId === 'tc-deny-2');
    const tr2 = entries.find((e) => e.kind === 'tool-result' && e.toolCallId === 'tc-deny-2');

    expect(tc1).toMatchObject({ kind: 'tool-call', toolCallId: 'tc-deny-1', name: 'box_exec', status: 'error' });
    expect(tr1).toMatchObject({
      kind: 'tool-result',
      toolCallId: 'tc-deny-1',
      isError: true,
      output: { error: 'User denied approval', denied: true, decision: 'deny' },
    });
    expect(tc2).toMatchObject({ kind: 'tool-call', toolCallId: 'tc-deny-2', name: 'box_write_file', status: 'error' });
    expect(tr2).toMatchObject({
      kind: 'tool-result',
      toolCallId: 'tc-deny-2',
      isError: true,
      output: { error: 'Skipped because user denied preceding approval request', denied: true, decision: 'deny' },
    });
    expect(fs.existsSync(path.join(wsDir, 'sibling.txt'))).toBe(false);
  });

  it('P1-3: analyzeLocalGrepRegexSafety allows safe disjoint quantified alternations while strictly flagging overlapping/nested ReDoS', () => {
    for (const safe of [
      '(foo|bar)+',
      '(TODO|FIXME)+',
      '(?:foo|bar)+',
      '(?:https?|wss?)://',
      '([a-z]|[0-9])+',
    ]) {
      expect(analyzeLocalGrepRegexSafety(safe), safe).toEqual({
        safeLinear: true,
        catastrophicNested: false,
      });
    }

    for (const unsafe of [
      '((a|aa))+',
      '(a|aa)+',
      '(a|a)+',
      '(ab|a)+',
      '(?:a|ab)+',
      '(a+)+',
      '((a+)b)+',
      '((a|b)|c)+',
      '(|a)+',
      '([a-z]|a)+',
    ]) {
      expect(analyzeLocalGrepRegexSafety(unsafe), unsafe).toEqual({
        safeLinear: false,
        catastrophicNested: true,
      });
    }

    expect(analyzeLocalGrepRegexSafety('(foo|bar)+.*')).toEqual({
      safeLinear: false,
      catastrophicNested: false,
    });
  });

  it('P1-5: ListAttachments computes chrono dedup over full set before slicing to limit and accumulates usedBoxPaths across rows; doc_extract_text throws AbortError mid-read', async () => {
    const { server, admin, wsDir } = await bootServer({ boxMode: 'host' });
    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });

    const usedChrono = new Set<string>();
    const paths: string[] = [];
    const boxPaths: string[] = [];
    const identicalContent = Buffer.from('shared duplicate attachment payload');

    for (let i = 1; i <= 3; i++) {
      const hostAbs = path.join(attDir, `src-${i}-report.txt`);
      fs.writeFileSync(hostAbs, identicalContent);
      const sha = crypto.createHash('sha256').update(identicalContent).digest('hex');
      server.db.db
        .prepare(
          `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(`att-${i}`, 'main', admin.id, 'report.txt', hostAbs, 'text/plain', identicalContent.length, sha, i * 1000);
      const boxPath = computeBoxAttachmentPath({
        ownerUserId: admin.id,
        conversationAgentId: 'main',
        fileName: 'report.txt',
        hostAbsPath: hostAbs,
        usedBoxPaths: usedChrono,
      });
      paths.push(hostAbs);
      boxPaths.push(boxPath);
      const diskDest = path.join(wsDir, boxPath.replace(/^\/workspace\//, ''));
      fs.mkdirSync(path.dirname(diskDest), { recursive: true });
      fs.writeFileSync(diskDest, identicalContent);
    }

    expect(new Set(boxPaths).size).toBe(3);

    const runner = {
      db: server.db,
      boxManager: server.kernel.boxManager,
      getHooks: () => ({}),
      getToolsForAgent: () => [],
    } as unknown as ToolRunnerAccess;

    // 1. Calling with limit=1 must still resolve newest att-3 to its hashed chrono path (not collide with att-1's plain report.txt)
    const lim1 = await execContentSubagentsTool(runner, 'main', admin.id, 'main', 'ListAttachments', { limit: 1 });
    expect(lim1?.isError).toBeFalsy();
    const atts1 = (lim1?.output as { attachments: Array<{ id: string; workspaceSynced: boolean; workspacePath?: string }> })
      .attachments;
    expect(atts1).toHaveLength(1);
    expect(atts1[0]).toMatchObject({ id: 'att-3', workspaceSynced: true, workspacePath: boxPaths[2] });

    // 2. Calling with limit=2 resolves att-3 and att-2 distinctly without colliding on plain report.txt
    const lim2 = await execContentSubagentsTool(runner, 'main', admin.id, 'main', 'ListAttachments', { limit: 2 });
    const atts2 = (lim2?.output as { attachments: Array<{ id: string; workspaceSynced: boolean; workspacePath?: string }> })
      .attachments;
    expect(atts2).toHaveLength(2);
    expect(atts2[0]).toMatchObject({ id: 'att-3', workspaceSynced: true, workspacePath: boxPaths[2] });
    expect(atts2[1]).toMatchObject({ id: 'att-2', workspaceSynced: true, workspacePath: boxPaths[1] });

    // 3. When att-3 happens to live at plain report.txt (via getSyncedBoxAttachmentPath) and att-2 lives at boxPaths[1],
    //    accumulated usedBoxPaths prevents att-2 from reusing plain report.txt.
    const hookRunner = {
      db: server.db,
      boxManager: server.kernel.boxManager,
      getHooks: () => ({
        getSyncedBoxAttachmentPath: (_convId: string, absPath: string) =>
          absPath === paths[2] ? boxPaths[0] : undefined,
      }),
      getToolsForAgent: () => [],
    } as unknown as ToolRunnerAccess;
    const limHook = await execContentSubagentsTool(hookRunner, 'main', admin.id, 'main', 'ListAttachments', { limit: 2 });
    const attsHook = (limHook?.output as { attachments: Array<{ id: string; workspaceSynced: boolean; workspacePath?: string }> })
      .attachments;
    expect(attsHook[0]).toMatchObject({ id: 'att-3', workspaceSynced: true, workspacePath: boxPaths[0] });
    expect(attsHook[1]).toMatchObject({ id: 'att-2', workspaceSynced: true, workspacePath: boxPaths[1] });

    // 4. doc_extract_text streaming chunk read loop throws AbortError when opts.signal aborts mid-read
    const bigTxt = path.join(attDir, 'big-abort.txt');
    fs.writeFileSync(bigTxt, Buffer.alloc(900 * 1024, 0x61));
    const ac = new AbortController();
    const origOpen = fs.promises.open.bind(fs.promises);
    let chunkReads = 0;
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...openArgs) => {
      const fh = await origOpen(...openArgs);
      const origRead = fh.read.bind(fh);
      fh.read = (async (...readArgs: Parameters<typeof fh.read>) => {
        const res = await origRead(...readArgs);
        chunkReads += 1;
        if (chunkReads >= 2) {
          ac.abort('cancelled mid-chunk-read');
        }
        return res;
      }) as typeof fh.read;
      return fh;
    });

    await expect(
      execContentSubagentsTool(runner, 'main', admin.id, 'main', 'doc_extract_text', { path: bigTxt }, { signal: ac.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(chunkReads).toBe(2);
  });
});
