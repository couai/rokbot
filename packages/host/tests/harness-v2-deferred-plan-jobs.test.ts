import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { HostServer } from '../src/server/app.js';
import {
  BackgroundJobManager,
  formatDeferredToolCatalog,
  partitionDeferredTools,
  PersistentShellTracker,
  searchDeferredTools,
} from '../src/kernel/engine/index.js';
import type { ToolSpec } from '../src/kernel/providers/types.js';

function makeTmpDir(prefix = 'rokbot-hv2-m2-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockOpenAi(
  handler: (body: Record<string, unknown>, callIndex: number) => {
    text?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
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

async function bootServer(baseUrl: string) {
  const dir = makeTmpDir();
  const wsDir = path.join(dir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  const server = new HostServer({
    dataDir: dir,
    host: '127.0.0.1',
    port: 0,
    forceDemoLlm: false,
    boxMode: 'host',
    hostBoxWorkspaceDir: wsDir,
  });
  await server.start();
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  server.db.saveModelConfig({
    providers: [{
      id: 'prov-test',
      name: 'Test',
      apiFormat: 'openai',
      baseUrl,
      apiKey: 'test-key',
    }],
    profiles: [{
      id: 'prof-test',
      name: 'Test Profile',
      providerId: 'prov-test',
      model: 'mock-gpt',
      contextWindowTokens: 128_000,
    }],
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

describe('harness v2 batch 2: deferred ToolSearch, persistent shell, background jobs & Plan Mode', () => {
  it('partitions deferred tools cleanly, searches by keyword/name, and activates schemas incrementally', () => {
    const specs: ToolSpec[] = [
      { name: 'WebSearch', description: 'Search web', parameters: { type: 'object', properties: {} } },
      { name: 'ToolSearch', description: 'Search tools', parameters: { type: 'object', properties: {} } },
      ...Array.from({ length: 50 }, (_, i) => ({
        name: `mcp_crm_tool_${i}`,
        description: i === 7 ? 'Create a Salesforce invoice record' : `Utility tool number ${i}`,
        parameters: { type: 'object', properties: { amount: { type: 'number' } } },
      })),
    ];

    const cold = partitionDeferredTools(specs, new Set(), { enabled: true, threshold: 45 });
    expect(cold.deferredActive).toBe(true);
    expect(cold.activeTools.map((t) => t.name)).toEqual(['ToolSearch', 'WebSearch']);
    expect(cold.deferredCatalog.length).toBe(50);

    const catalogText = formatDeferredToolCatalog(cold.deferredCatalog);
    expect(catalogText).toContain('mcp_crm_tool_7');
    expect(catalogText).toContain('ToolSearch');

    const matches = searchDeferredTools(specs, { query: 'salesforce invoice' });
    expect(matches[0]?.name).toBe('mcp_crm_tool_7');

    const warm = partitionDeferredTools(specs, new Set(['mcp_crm_tool_7']), { enabled: true, threshold: 45 });
    expect(warm.activeTools.map((t) => t.name)).toContain('mcp_crm_tool_7');
    expect(warm.deferredCatalog.length).toBe(49);
  });

  it('persists shell cwd/env via sessionId and manages background jobs lifecycle', async () => {
    const tracker = new PersistentShellTracker();
    const wrap1 = tracker.wrapCommand('main', 's1', 'cd /tmp && export MY_TOKEN=abc123');
    expect(wrap1.cwd).toBeUndefined();
    const consumed1 = tracker.consumeResult(
      'main',
      's1',
      'hello\n__ROKBOT_CWD_START__/tmp__ROKBOT_CWD_END__\n__ROKBOT_ENV_START__\nMY_TOKEN=abc123\n__ROKBOT_ENV_END__\n',
      { exitCode: 0, baseEnv: {} },
    );
    expect(consumed1.cleanStdout.trim()).toBe('hello');
    expect(consumed1.cwd).toBe('/tmp');
    const wrap2 = tracker.wrapCommand('main', 's1', 'echo $MY_TOKEN');
    expect(wrap2.cwd).toBe('/tmp');
    expect(wrap2.env.MY_TOKEN).toBe('abc123');
    tracker.reset('main', 's1');
    expect(tracker.get('main', 's1')).toBeUndefined();

    // Background job lifecycle
    const mgr = new BackgroundJobManager();
    cleanups.push(() => mgr.shutdownAll());
    const job = mgr.startJob({
      agentId: 'main',
      command: 'echo first-line; sleep 0.1; echo second-line',
    });
    expect(job.status).toBe('running');
    expect(mgr.listJobs('main').length).toBe(1);
    await new Promise((r) => setTimeout(r, 400));
    const read = mgr.readJob('main', job.jobId, { grep: 'second' });
    expect(read.ok).toBe(true);
    expect(read.output).toContain('second-line');
    expect(read.job?.status).toBe('completed');

    const longJob = mgr.startJob({ agentId: 'main', command: 'sleep 30' });
    const stopped = mgr.stopJob('main', longJob.jobId);
    expect(stopped.ok).toBe(true);
    expect(stopped.job?.status).toBe('killed');
  });

  it('enforces read-only write gating in Plan Mode across persistence and unblocks upon approval', async () => {
    const mock = await createMockOpenAi(() => ({ text: 'ok' }));
    cleanups.push(mock.close);
    const { server, dir, userId } = await bootServer(mock.url);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    await server.kernel.tools.execute('main', userId, 'ManagePlan', {
      action: 'enter',
      title: 'Refactor cache',
      content: 'Step 1: measure. Step 2: optimize.',
    });

    // Mutating tools are blocked while planning
    const blocked = server.kernel.tools.checkAutoReview('main', userId, 'box_write_file', {
      path: 'src/a.ts',
      content: 'x',
    });
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toContain('Plan mode is active');

    // Read-only tools stay allowed
    const allowedRead = server.kernel.tools.checkAutoReview('main', userId, 'box_read_file', {
      path: 'src/a.ts',
    });
    expect(allowedRead.blocked).toBeFalsy();

    // Runtime section reflects active plan
    expect(server.kernel.planMode.formatRuntimeSection('main')).toContain('READ-ONLY GUARD ACTIVE');

    // Submit -> Approve unlocks writes
    await server.kernel.tools.execute('main', userId, 'ManagePlan', { action: 'submit' });
    expect(server.kernel.planMode.isWriteGated('main')).toBe(true);

    await server.kernel.tools.execute('main', userId, 'ManagePlan', { action: 'approve', feedback: 'LGTM' });
    expect(server.kernel.planMode.isWriteGated('main')).toBe(false);
    expect(server.db.getAgentPlan('main')?.status).toBe('approved');
  });
});
