import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSessionProjection,
  runDeclarativeWorkflow,
  runTrajectoryEval,
  SESSION_PROJECTION_VERSION,
  SpanCollector,
} from '../src/kernel/engine/index.js';
import { HostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('harness v3: persistent stdio MCP, DAG workflow engine, W3C traces, session projection & eval harness', () => {
  it('speaks JSON-RPC 2.0 tools/resources/prompts over persistent stdio MCP and cleans up on close', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-hv3-mcp-'));
    const serverScript = path.join(dir, 'mock-mcp.mjs');
    fs.writeFileSync(
      serverScript,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {}, resources: {}, prompts: {} } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo', description: 'Echo text', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { echoed: msg.params?.arguments?.text ?? '' } }) + '\\n');
  } else if (msg.method === 'resources/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { resources: [{ uri: 'memo://alpha', name: 'Alpha' }] } }) + '\\n');
  } else if (msg.method === 'resources/read') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { contents: [{ uri: msg.params?.uri, text: 'hello resource' }] } }) + '\\n');
  } else if (msg.method === 'prompts/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { prompts: [{ name: 'summarize', description: 'Summarize note' }] } }) + '\\n');
  }
});
`,
      'utf8',
    );

    const server = new HostServer({
      dataDir: dir,
      host: '127.0.0.1',
      port: 0,
      forceDemoLlm: true,
      boxMode: 'none',
    });
    await server.start();
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });

    const now = Date.now();
    server.db.db
      .prepare(
        `INSERT INTO connectors (id, catalog_id, name, kind, enabled, status, config_json, tools_json, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, 'stdio', 1, 'connected', ?, ?, ?, ?)`,
      )
      .run(
        'stdio-demo',
        null,
        'Stdio Demo',
        JSON.stringify({ command: process.execPath, args: [serverScript] }),
        JSON.stringify([{ name: 'echo', description: 'Echo', enabled: true, inputSchema: { type: 'object' } }]),
        now,
        now,
      );

    const callRes = await server.connectors.executeTool('stdio-demo', 'echo', { text: 'ping' }, { userId: admin.id, role: 'admin' });
    expect(callRes.isError).toBeFalsy();
    expect(callRes.output).toEqual({ echoed: 'ping' });

    const resList = await server.connectors.listResources('stdio-demo', { userId: admin.id, role: 'admin' });
    expect((resList.output as { resources: Array<{ uri: string }> }).resources[0]?.uri).toBe('memo://alpha');

    const resRead = await server.connectors.readResource('stdio-demo', 'memo://alpha', { userId: admin.id, role: 'admin' });
    expect((resRead.output as { contents: Array<{ text: string }> }).contents[0]?.text).toBe('hello resource');

    const prompts = await server.connectors.listPrompts('stdio-demo', { userId: admin.id, role: 'admin' });
    expect((prompts.output as { prompts: Array<{ name: string }> }).prompts[0]?.name).toBe('summarize');

    expect(server.connectors.stdioPool.isRunning('stdio-demo')).toBe(true);
    server.connectors.close();
    expect(server.connectors.stdioPool.isRunning('stdio-demo')).toBe(false);
  });

  it('executes DAG workflows with parallel fan-out, reduce templating, cycle rejection, and abort', async () => {
    const res = await runDeclarativeWorkflow(
      {
        name: 'fanout-demo',
        steps: [
          { id: 'fan', kind: 'parallel', items: ['a', 'b', 'c'], prompt: 'Analyze {{item}}', maxConcurrency: 2 },
          { id: 'sum', kind: 'reduce', dependsOn: ['fan'], prompt: 'Combine:\n{{steps.fan}}' },
        ],
      },
      async ({ prompt }) => ({ ok: true, result: `[done:${prompt.replace(/\s+/g, ' ').slice(0, 40)}]` }),
    );
    expect(res.ok).toBe(true);
    expect(res.steps.length).toBe(2);
    expect(res.steps[0]?.itemOutputs?.length).toBe(3);
    expect(res.finalOutput).toContain('Analyze a');

    // Cycle rejection
    const cyclic = await runDeclarativeWorkflow(
      {
        steps: [
          { id: 'a', kind: 'subagent', dependsOn: ['b'], prompt: 'a' },
          { id: 'b', kind: 'subagent', dependsOn: ['a'], prompt: 'b' },
        ],
      },
      async () => ({ ok: true, result: 'x' }),
    );
    expect(cyclic.ok).toBe(false);
    expect(cyclic.error).toMatch(/cycle/i);

    // AbortSignal cancellation
    const ac = new AbortController();
    ac.abort();
    const aborted = await runDeclarativeWorkflow(
      { steps: [{ id: 's1', kind: 'subagent', prompt: 'hi' }] },
      async () => ({ ok: true, result: 'should not run' }),
      { signal: ac.signal },
    );
    expect(aborted.ok).toBe(false);
  });

  it('records W3C spans, builds unified v1 session projection, and scores trajectory evaluations', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-hv3-obs-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const exportFile = path.join(dir, 'spans.jsonl');

    const collector = new SpanCollector({ exportFile });
    const root = collector.startSpan('turn', { agentId: 'main' });
    const child = collector.startSpan('tool.call', { agentId: 'main', tool: 'WebSearch' }, root);
    collector.endSpan(child, 'ok');
    collector.endSpan(root, 'ok');

    expect(root.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(child.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(child.parentSpanId).toBe(root.spanId);
    expect(collector.getTrace(root.traceId).length).toBe(2);
    expect(fs.readFileSync(exportFile, 'utf8').trim().split('\n').length).toBe(2);

    const proj = buildSessionProjection({
      agentId: 'main',
      isRunning: false,
      workingState: { touchedFiles: ['a.ts'], verifications: [], keyDecisions: [], activeConstraints: [] },
      recentSpans: collector.getRecentSpans(10, 'main'),
    });
    expect(proj.version).toBe(SESSION_PROJECTION_VERSION);
    expect(proj.workingState.touchedFiles).toEqual(['a.ts']);
    expect(proj.recentSpans.length).toBe(2);

    const evalSummary = await runTrajectoryEval(
      [
        {
          id: 'fast-chat',
          prompt: '你好',
          assertions: [
            { type: 'contains', value: '你好' },
            { type: 'toolNotCalled', name: 'ManagePlan' },
            { type: 'maxSteps', value: 2 },
            { type: 'cacheHitRateAtLeast', value: 0.9 },
          ],
        },
        {
          id: 'failing-case',
          prompt: 'test',
          assertions: [{ type: 'contains', value: 'missing' }],
        },
      ],
      async (tc) => ({
        outputText: tc.id === 'fast-chat' ? '你好！今天过得怎么样？' : 'nope',
        toolsCalled: [],
        steps: 1,
        latencyMs: 250,
        cacheHitRate: 0.95,
      }),
    );
    expect(evalSummary.total).toBe(2);
    expect(evalSummary.passed).toBe(1);
    expect(evalSummary.passRate).toBe(0.5);
    expect(evalSummary.avgCacheHitRate).toBe(0.95);
  });
});
