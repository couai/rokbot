import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostServer } from '../src/server/app.js';
import {
  executeToolBatch,
  READ_ONLY_CONCURRENT_TOOLS,
  StreamingToolPrefetcher,
  ToolSpillStore,
} from '../src/kernel/engine/index.js';
import { pruneHistoricalToolResults } from '../src/kernel/context-pruning.js';

function makeTmpDir(prefix = 'rokbot-hv2-m1-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockOpenAi(
  handler: (body: Record<string, unknown>, callIndex: number) => {
    text?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
    usage?: { prompt_tokens: number; completion_tokens: number; prompt_tokens_details?: { cached_tokens: number } };
  },
) {
  let idx = 0;
  const bodies: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      bodies.push(parsed);
      const reply = handler(parsed, idx++);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (reply.text) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply.text } }] })}\n\n`);
      }
      if (reply.toolCalls) {
        reply.toolCalls.forEach((tc, i) => {
          res.write(
            `data: ${JSON.stringify({
              choices: [{
                delta: {
                  tool_calls: [{
                    index: i,
                    id: tc.id,
                    type: 'function',
                    function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                  }],
                },
              }],
            })}\n\n`,
          );
        });
      }
      if (reply.usage) {
        res.write(`data: ${JSON.stringify({ choices: [], usage: reply.usage })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: reply.toolCalls?.length ? 'tool_calls' : 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  return new Promise<{ url: string; bodies: Array<Record<string, unknown>>; close: () => Promise<void> }>((resolve) => {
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

async function bootServer(baseUrl: string, extra?: { workspaceRoot?: string; boxMode?: 'host' | 'none' }) {
  const dir = makeTmpDir();
  const wsDir = extra?.workspaceRoot ?? path.join(dir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  const server = new HostServer({
    dataDir: dir,
    host: '127.0.0.1',
    port: 0,
    forceDemoLlm: false,
    boxMode: extra?.boxMode ?? 'host',
    hostBoxWorkspaceDir: wsDir,
  });
  await server.start();
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  server.db.saveModelConfig({
    providers: [
      {
        id: 'prov-test',
        name: 'Test',
        apiFormat: 'openai',
        baseUrl,
        apiKey: 'test-key',
      },
    ],
    profiles: [
      {
        id: 'prof-test',
        name: 'Test Profile',
        providerId: 'prov-test',
        model: 'mock-gpt',
        contextWindowTokens: 128_000,
        summaryThresholdTokens: 96_000,
      },
    ],
    defaultRoute: { profileId: 'prof-test' },
  });
  server.router.reloadFromDb();
  return { server, dir, wsDir, userId: admin.id };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe('harness v2 batch 1: read-only concurrency, spill-to-disk, subagent parity & team board', () => {
  it('fixes READ_ONLY_CONCURRENT_TOOLS and supports dynamic readOnlyHint concurrency & streaming prefetch', async () => {
    for (const realTool of [
      'WebSearch',
      'WebFetch',
      'RecallMemory',
      'ListRoutines',
      'ListAttachments',
      'search_transcripts',
      'doc_extract_text',
      'oasis_browse',
      'ReadSpilledOutput',
      'ToolSearch',
      'ListBackgroundJobs',
      'ReadBackgroundJob',
    ]) {
      expect(READ_ONLY_CONCURRENT_TOOLS.has(realTool)).toBe(true);
    }
    for (const stale of ['web_search', 'web_fetch', 'list_routines', 'read_memory', 'search_memory']) {
      expect(READ_ONLY_CONCURRENT_TOOLS.has(stale)).toBe(false);
    }

    // Dynamic isReadOnly callback enables streaming prefetch for MCP readOnlyHint tools
    let prefetched = false;
    const prefetcher = new StreamingToolPrefetcher<string>({
      maxConcurrency: 8,
      isReadOnly: (tc) => tc.name === 'mcp_custom_read',
    });
    const accepted = prefetcher.maybePrefetch(
      { id: 'c1', name: 'mcp_custom_read', arguments: {} },
      true,
      async () => {
        prefetched = true;
        return 'ok';
      },
    );
    expect(accepted).toBe(true);
    expect(await prefetcher.take('c1')).toBe('ok');
    expect(prefetched).toBe(true);

    // executeToolBatch runs up to 8 read-only calls concurrently in strict replay order
    let active = 0;
    let peak = 0;
    const order: string[] = [];
    const calls = Array.from({ length: 6 }, (_, i) => ({ id: `t${i}`, name: 'WebSearch', arguments: { query: `q${i}` } }));
    const res = await executeToolBatch<string>(calls, {
      maxConcurrency: 8,
      executeOne: async (tc) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 25));
        active -= 1;
        return { status: 'completed', outcome: { toolCall: tc, index: 0, result: tc.id, isError: false, classification: 'none' } };
      },
      onOutcome: (o) => { order.push(o.result); },
    });
    expect(res.paused).toBe(false);
    expect(peak).toBeGreaterThanOrEqual(4);
    expect(order).toEqual(['t0', 't1', 't2', 't3', 't4', 't5']);
  });

  it('spills oversized tool outputs to disk, reads/greps via ReadSpilledOutput, rejects traversal, and spills during historical pruning', async () => {
    const mock = await createMockOpenAi(() => ({ text: 'ok' }));
    cleanups.push(mock.close);
    const { server, dir, userId } = await bootServer(mock.url);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const lines = Array.from({ length: 1200 }, (_, i) => `line-${i + 1}: ${'x'.repeat(40)}${i === 777 ? ' NEEDLE_TOKEN_99' : ''}`);
    const bigText = lines.join('\n');
    const store = new ToolSpillStore(path.join(dir, 'tool-spills'));
    const rec = store.save('main', 'box_exec', bigText);
    expect(rec.lineCount).toBe(1200);
    expect(rec.byteLength).toBeGreaterThan(32_768);

    const preview = store.formatPreview(bigText, rec, { headChars: 200, tailChars: 100 });
    expect(preview).toContain(`spillId="${rec.spillId}"`);
    expect(preview).toContain('ReadSpilledOutput');

    const grepRes = await server.kernel.tools.execute('main', userId, 'ReadSpilledOutput', {
      spillId: rec.spillId,
      grep: 'NEEDLE_TOKEN_99',
    });
    expect(grepRes.isError).toBeFalsy();
    const gOut = grepRes.output as { ok: boolean; matchCount: number; content: string };
    expect(gOut.ok).toBe(true);
    expect(gOut.matchCount).toBe(1);
    expect(gOut.content).toContain('778:');

    const sliceRes = await server.kernel.tools.execute('main', userId, 'ReadSpilledOutput', {
      spillId: rec.spillId,
      offset: 10,
      limit: 3,
    });
    expect(String((sliceRes.output as { content: string }).content)).toContain('10: line-10');

    const badRes = await server.kernel.tools.execute('main', userId, 'ReadSpilledOutput', {
      spillId: '../secret',
    });
    expect(badRes.isError).toBe(true);

    // Historical pruning invokes onEvictOversized spill hook instead of silently dropping content
    const huge = 'A'.repeat(12_000);
    const pruned = pruneHistoricalToolResults(
      [
        { role: 'user', content: 'start' },
        { role: 'assistant', content: '', toolCalls: [{ id: '1', name: 'WebFetch', arguments: {} }] },
        { role: 'tool', toolCallId: '1', name: 'WebFetch', content: huge },
        { role: 'assistant', content: '', toolCalls: [{ id: '2', name: 'WebFetch', arguments: {} }] },
        { role: 'tool', toolCallId: '2', name: 'WebFetch', content: huge },
        { role: 'assistant', content: '', toolCalls: [{ id: '3', name: 'WebFetch', arguments: {} }] },
        { role: 'tool', toolCallId: '3', name: 'WebFetch', content: huge },
        { role: 'assistant', content: '', toolCalls: [{ id: '4', name: 'WebFetch', arguments: {} }] },
        { role: 'tool', toolCallId: '4', name: 'WebFetch', content: huge },
        { role: 'assistant', content: '', toolCalls: [{ id: '5', name: 'WebFetch', arguments: {} }] },
        { role: 'tool', toolCallId: '5', name: 'WebFetch', content: huge },
        { role: 'assistant', content: '', toolCalls: [{ id: '6', name: 'WebFetch', arguments: {} }] },
        { role: 'tool', toolCallId: '6', name: 'WebFetch', content: huge },
        { role: 'assistant', content: '', toolCalls: [{ id: '7', name: 'WebFetch', arguments: {} }] },
        { role: 'tool', toolCallId: '7', name: 'WebFetch', content: huge },
        { role: 'assistant', content: '', toolCalls: [{ id: '8', name: 'WebFetch', arguments: {} }] },
        { role: 'tool', toolCallId: '8', name: 'WebFetch', content: huge },
        { role: 'assistant', content: '', toolCalls: [{ id: '9', name: 'WebFetch', arguments: {} }] },
        { role: 'tool', toolCallId: '9', name: 'WebFetch', content: huge },
        { role: 'user', content: 'latest' },
      ],
      {
        onEvictOversized: (m) => {
          const r = store.save('main', m.name, m.content);
          return store.formatPreview(m.content, r, { headChars: 200, tailChars: 100 });
        },
      },
    );
    expect(pruned.some((m) => m.role === 'tool' && m.content.includes('spillId="'))).toBe(true);
  });

  it('gives subagents parallel tool batching, spill cap, usage recording, durable resume, worktree isolation, and TeamTasks CAS', async () => {
    const repoDir = makeTmpDir('rokbot-hv2-repo-');
    execFileSync('git', ['init'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'hello\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    let step = 0;
    const mock = await createMockOpenAi((body) => {
      step += 1;
      if (step === 1) {
        return {
          toolCalls: [
            { id: 'r1', name: 'ReadNote', arguments: { title: 'big-a' } },
            { id: 'r2', name: 'ReadNote', arguments: { title: 'big-b' } },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 20 },
        };
      }
      if (step === 2) {
        const toolMsg = (body.messages as Array<{ role: string; content: string }>).find((m) => m.role === 'tool');
        expect(String(toolMsg?.content ?? '')).toContain('spillId="');
        return {
          text: 'Initial subagent done.',
          usage: { prompt_tokens: 220, completion_tokens: 15 },
        };
      }
      return {
        text: 'Resumed with full history!',
        usage: { prompt_tokens: 260, completion_tokens: 12 },
      };
    });
    cleanups.push(mock.close);

    const { server, dir, userId } = await bootServer(mock.url, { workspaceRoot: repoDir });
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
    });

    const spy = vi.spyOn(server.kernel.tools, 'execute').mockImplementation(async (_a, _u, name) => {
      if (name === 'ReadNote') {
        await new Promise((r) => setTimeout(r, 20));
        return { output: 'Z'.repeat(40_000), isError: false };
      }
      return { output: { ok: true }, isError: false };
    });

    const subRes = await server.kernel.runSubagent({
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId,
      prompt: 'Inspect notes in isolated worktree',
      subagentType: 'generalPurpose',
      worktree: true,
    });
    spy.mockRestore();

    expect(subRes.ok).toBe(true);
    expect(subRes.result).toBe('Initial subagent done.');
    expect(subRes.worktreePath).toBeTruthy();
    expect(subRes.worktreeBranch).toMatch(/^rokbot\/sub-/);
    expect(fs.existsSync(subRes.worktreePath!)).toBe(true);

    // Usage ledger records kind='subagent'
    const usageRows = server.db.db
      .prepare("SELECT kind, input_tokens FROM token_usage_events WHERE kind = 'subagent'")
      .all() as Array<{ kind: string; input_tokens: number }>;
    expect(usageRows.length).toBeGreaterThanOrEqual(2);

    // Durable session persists and resumes synchronously when dualBrainFrontdesk is disabled
    server.db.setHostSettings(userId, 'admin', { dualBrainFrontdesk: false });
    const resumed = await server.kernel.tools.execute('main', userId, 'message_subagent', {
      subagentId: subRes.subagentId,
      message: 'Now follow up on what you found.',
    });
    expect(resumed.isError).toBeFalsy();
    const resOut = resumed.output as { mode: string; ok: boolean; result: string };
    expect(resOut.mode).toBe('resumed');
    expect(resOut.ok).toBe(true);
    expect(resOut.result).toBe('Resumed with full history!');

    // TeamTasks shared board with atomic CAS claim
    const created = await server.kernel.tools.execute('main', userId, 'TeamTasks', {
      action: 'create',
      title: 'Fix flaky test',
    });
    const taskId = (created.output as { task: { id: string } }).task.id;
    const claim1 = await server.kernel.tools.execute('main', userId, 'TeamTasks', {
      action: 'claim',
      taskId,
      ownerId: 'sub-1',
    });
    expect((claim1.output as { ok: boolean }).ok).toBe(true);
    const claim2 = await server.kernel.tools.execute('main', userId, 'TeamTasks', {
      action: 'claim',
      taskId,
      ownerId: 'sub-2',
    });
    expect(claim2.isError).toBe(true);
    const done = await server.kernel.tools.execute('main', userId, 'TeamTasks', {
      action: 'complete',
      taskId,
      result: 'Verified green',
    });
    expect((done.output as { ok: boolean; task: { status: string } }).task.status).toBe('done');
  });
});
