import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { EventBus } from '../src/events/bus.js';
import { getPluginEngine } from '../src/plugins/engine.js';
import { issueUiTicket, MAX_UI_TICKETS, verifyUiTicketDetails } from '../src/plugins/engine/ui-tickets.js';
import type { UiTicketEntry } from '../src/plugins/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { applyHostBundle } from '../src/server/updates/apply-host.js';
import { findExtractedHostRoot } from '../src/server/updates/archive.js';
import { HostDatabase } from '../src/storage/db.js';
import { resolveDocExtractWorkerSpec } from '../src/util/doc-extract.js';

const HOST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function buildTarGz(entries: Array<{ name: string; content: string | Buffer }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = typeof entry.content === 'string' ? Buffer.from(entry.content, 'utf8') : entry.content;
    const hdr = Buffer.alloc(512, 0);
    Buffer.from(entry.name, 'utf8').copy(hdr, 0, 0, 100);
    Buffer.from('0000644\0', 'ascii').copy(hdr, 100);
    Buffer.from('0000000\0', 'ascii').copy(hdr, 108);
    Buffer.from('0000000\0', 'ascii').copy(hdr, 116);
    Buffer.from(`${data.length.toString(8).padStart(11, '0')}\0`, 'ascii').copy(hdr, 124);
    Buffer.from('00000000000\0', 'ascii').copy(hdr, 136);
    hdr.fill(0x20, 148, 156);
    hdr[156] = '0'.charCodeAt(0);
    Buffer.from('ustar\0', 'ascii').copy(hdr, 257);
    Buffer.from('00', 'ascii').copy(hdr, 263);
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += hdr[i]!;
    Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(hdr, 148);
    blocks.push(hdr);
    if (data.length > 0) {
      const padLen = (512 - (data.length % 512)) % 512;
      blocks.push(data, Buffer.alloc(padLen, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

function startMockOpenAi(
  handler: (
    callIndex: number,
    body: { messages?: Array<{ role?: string; content?: unknown; tool_calls?: unknown; tool_call_id?: string }> },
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
      let parsedBody: {
        messages?: Array<{ role?: string; content?: unknown; tool_calls?: unknown; tool_call_id?: string }>;
      } = {};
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

describe('Wave 54-H1: parkedBatch emit_widget/emit_user_form siblings, host packaging/installDir/realpath, bounded UI tickets', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  async function bootServer(mockOpenAiUrl: string) {
    const dir = makeTempDir('rokbot-w54-');
    const wsDir = path.join(dir, 'workspace');
    fs.mkdirSync(wsDir, { recursive: true });
    const server: HostServer = createHostServer({
      dataDir: dir,
      port: 0,
      forceDemoLlm: false,
      boxMode: 'host',
      hostBoxWorkspaceDir: wsDir,
      hostBoxGuiEnabled: false,
    });
    cleanups.push(() => server.stop().catch(() => undefined));
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'Test' });
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [
          { id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mockOpenAiUrl, apiKey: 'sk-mock-1234' },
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
    await server.start(false);
    return { server, admin, token, dir, wsDir };
  }

  it('P1-1a: emit_widget behind approval parks trailing siblings, emits widget card instead of Unknown tool, and drains remainingCalls on respondToWidget', async () => {
    const httpServers: http.Server[] = [];
    cleanups.push(() => Promise.all(httpServers.map((s) => new Promise<void>((r) => s.close(() => r())))));

    let llmCalls = 0;
    const capturedBodies: Array<{ messages?: Array<{ role?: string; content?: unknown }> }> = [];
    const mockUrl = await startMockOpenAi((idx, body) => {
      llmCalls = idx;
      capturedBodies.push(body);
      if (idx === 1) {
        return {
          toolCalls: [
            {
              id: 'tc-apr-1',
              name: 'request_approval',
              arguments: { title: 'Confirm action', toolName: 'workflow', reason: 'Proceed?' },
            },
            {
              id: 'tc-w-1',
              name: 'emit_widget',
              arguments: {
                prompt: 'Choose target env',
                options: [
                  { id: 'staging', label: 'Staging', value: 'staging' },
                  { id: 'prod', label: 'Prod', value: 'prod' },
                ],
              },
            },
            {
              id: 'tc-write-1',
              name: 'box_write_file',
              arguments: { path: 'after-widget.txt', content: 'from-sibling' },
            },
          ],
        };
      }
      return { content: 'All done after widget and file write.' };
    }, httpServers);

    const { server, admin, token, wsDir } = await bootServer(mockUrl);
    server.db.setHostSettings(admin.id, 'admin', { localToolPermission: 'always' });

    const client = new HostHttpClient({ baseUrl: server.url, token });
    await client.sendPrompt({ agentId: 'main', clientNonce: 'w54-widget-behind-apr', prompt: 'Start workflow' });

    const aprRow = await waitFor(
      () => server.db.db.prepare("SELECT entry_id FROM approvals WHERE status = 'pending'").get() as { entry_id: string } | undefined,
      (v) => v !== undefined,
    );

    // Approve request_approval -> must emit widget card (not Unknown tool) and pause before box_write_file or LLM resume
    await server.kernel.resolveApproval({ agentId: 'main', entryId: aprRow!.entry_id, decision: 'allow' });
    await server.kernel.drainAgent('main');

    expect(llmCalls).toBe(1);
    expect(fs.existsSync(path.join(wsDir, 'after-widget.txt'))).toBe(false);

    const entriesAfterApr = server.db.getTranscriptTail('main', undefined, 50).entries;
    const unknownToolErr = entriesAfterApr.find(
      (e) => e.kind === 'tool-result' && JSON.stringify(e).includes('Unknown tool'),
    );
    expect(unknownToolErr).toBeUndefined();

    const widgetEntry = entriesAfterApr.find(
      (e) => e.kind === 'send-message' && (e as { message?: { type?: string } }).message?.type === 'widget',
    );
    expect(widgetEntry).toBeTruthy();
    expect(server.db.getAgentRecord('main')?.awaitingUserResponse).toEqual({
      kind: 'widget',
      entryId: widgetEntry!.id,
    });

    // Respond to widget -> executes parked box_write_file sibling BEFORE resuming turn 2
    await client.request('POST', '/api/respondToWidget', {
      body: { agentId: 'main', entryId: widgetEntry!.id, value: 'staging' },
    });
    await server.kernel.drainAgent('main');
    await waitFor(() => llmCalls, (n) => n >= 2);

    expect(fs.readFileSync(path.join(wsDir, 'after-widget.txt'), 'utf8')).toBe('from-sibling');
    const entriesFinal = server.db.getTranscriptTail('main', undefined, 100).entries;
    expect(entriesFinal.some((e) => e.kind === 'tool-call' && e.toolCallId === 'tc-write-1' && e.status === 'done')).toBe(true);
    expect(entriesFinal.some((e) => e.kind === 'tool-result' && e.toolCallId === 'tc-write-1' && !e.isError)).toBe(true);
  });

  it('P1-1b: submitUserForm drains trailing sibling tools, pausing cleanly on nested approvals before resuming turn', async () => {
    const httpServers: http.Server[] = [];
    cleanups.push(() => Promise.all(httpServers.map((s) => new Promise<void>((r) => s.close(() => r())))));

    let llmCalls = 0;
    const mockUrl = await startMockOpenAi((idx) => {
      llmCalls = idx;
      if (idx === 1) {
        return {
          toolCalls: [
            {
              id: 'tc-form-1',
              name: 'emit_user_form',
              arguments: {
                title: 'Deploy Settings',
                prompt: 'Fill service name',
                fields: [{ name: 'service', label: 'Service', type: 'text' }],
              },
            },
            {
              id: 'tc-read-1',
              name: 'box_read_file',
              arguments: { path: 'readme.txt' },
            },
            {
              id: 'tc-exec-ask',
              name: 'box_exec',
              arguments: { command: 'echo nested-after-form' },
            },
            {
              id: 'tc-write-3',
              name: 'box_write_file',
              arguments: { path: 'after-nested-apr.txt', content: 'after-nested-approval' },
            },
          ],
        };
      }
      return { content: 'Completed form and nested approval.' };
    }, httpServers);

    const { server, admin, token, wsDir } = await bootServer(mockUrl);
    server.db.setHostSettings(admin.id, 'admin', { localToolPermission: 'ask' });
    fs.writeFileSync(path.join(wsDir, 'readme.txt'), 'hello-w54', 'utf8');

    const client = new HostHttpClient({ baseUrl: server.url, token });
    await client.sendPrompt({ agentId: 'main', clientNonce: 'w54-form-nested', prompt: 'Ask form then run' });
    await server.kernel.drainAgent('main');

    const formEntry = server.db
      .getTranscriptTail('main', undefined, 50)
      .entries.find((e) => e.kind === 'send-message' && (e as { message?: { type?: string } }).message?.type === 'user-form');
    expect(formEntry).toBeTruthy();

    // Submit form -> executes box_read_file, then pauses on nested box_exec approval without resuming LLM yet
    await client.request('POST', '/api/submitUserForm', {
      body: { agentId: 'main', entryId: formEntry!.id, values: { service: 'api' } },
    });
    await server.kernel.drainAgent('main');

    expect(llmCalls).toBe(1);
    const entriesMid = server.db.getTranscriptTail('main', undefined, 50).entries;
    const readRes = entriesMid.find((e) => e.kind === 'tool-result' && e.toolCallId === 'tc-read-1');
    expect(readRes).toBeTruthy();
    expect(JSON.stringify(readRes?.output)).toContain('hello-w54');

    const nestedApr1 = await waitFor(
      () => server.db.db.prepare("SELECT entry_id FROM approvals WHERE status = 'pending'").get() as { entry_id: string } | undefined,
      (v) => v !== undefined,
    );
    expect(fs.existsSync(path.join(wsDir, 'after-nested-apr.txt'))).toBe(false);

    // Approve nested box_exec -> executes box_exec and parks approval for trailing box_write_file
    await server.kernel.resolveApproval({ agentId: 'main', entryId: nestedApr1!.entry_id, decision: 'allow' });
    await server.kernel.drainAgent('main');
    expect(llmCalls).toBe(1);
    expect(fs.existsSync(path.join(wsDir, 'after-nested-apr.txt'))).toBe(false);

    const nestedApr2 = await waitFor(
      () => server.db.db.prepare("SELECT entry_id FROM approvals WHERE status = 'pending'").get() as { entry_id: string } | undefined,
      (v) => v !== undefined,
    );

    // Approve trailing box_write_file -> executes write and resumes turn 2
    await server.kernel.resolveApproval({ agentId: 'main', entryId: nestedApr2!.entry_id, decision: 'allow' });
    await server.kernel.drainAgent('main');
    await waitFor(() => llmCalls, (n) => n >= 2);

    expect(fs.readFileSync(path.join(wsDir, 'after-nested-apr.txt'), 'utf8')).toBe('after-nested-approval');
  });

  it('P1-1c: dismissWidget and dismissUserForm skip parked siblings with balanced error tool-call/result entries and resume cleanly', async () => {
    const httpServers: http.Server[] = [];
    cleanups.push(() => Promise.all(httpServers.map((s) => new Promise<void>((r) => s.close(() => r())))));

    let llmCalls = 0;
    const mockUrl = await startMockOpenAi((idx) => {
      llmCalls = idx;
      if (idx === 1) {
        return {
          toolCalls: [
            {
              id: 'tc-w-dismiss',
              name: 'emit_widget',
              arguments: { prompt: 'Pick one', options: [{ id: 'a', label: 'A', value: 'a' }] },
            },
            {
              id: 'tc-skip-w',
              name: 'box_write_file',
              arguments: { path: 'should-not-write-widget.txt', content: 'nope' },
            },
          ],
        };
      }
      if (idx === 2) {
        return {
          toolCalls: [
            {
              id: 'tc-f-dismiss',
              name: 'emit_user_form',
              arguments: { title: 'Form', prompt: 'Enter', fields: [{ name: 'x', label: 'X', type: 'text' }] },
            },
            {
              id: 'tc-skip-f',
              name: 'box_write_file',
              arguments: { path: 'should-not-write-form.txt', content: 'nope' },
            },
          ],
        };
      }
      return { content: 'Acknowledged dismissal.' };
    }, httpServers);

    const { server, admin, token, wsDir } = await bootServer(mockUrl);
    server.db.setHostSettings(admin.id, 'admin', { localToolPermission: 'always' });

    const client = new HostHttpClient({ baseUrl: server.url, token });
    await client.sendPrompt({ agentId: 'main', clientNonce: 'w54-dismiss-parked', prompt: 'Start dismiss test' });
    await server.kernel.drainAgent('main');

    const wEntry = server.db
      .getTranscriptTail('main', undefined, 50)
      .entries.find((e) => e.kind === 'send-message' && (e as { message?: { type?: string } }).message?.type === 'widget');
    expect(wEntry).toBeTruthy();

    await client.request('POST', '/api/dismissWidget', { body: { agentId: 'main', entryId: wEntry!.id } });
    await server.kernel.drainAgent('main');
    await waitFor(() => llmCalls, (n) => n >= 2);

    expect(fs.existsSync(path.join(wsDir, 'should-not-write-widget.txt'))).toBe(false);
    const entriesAfterW = server.db.getTranscriptTail('main', undefined, 50).entries;
    expect(entriesAfterW.find((e) => e.kind === 'tool-call' && e.toolCallId === 'tc-skip-w')).toMatchObject({
      status: 'error',
    });
    expect(entriesAfterW.find((e) => e.kind === 'tool-result' && e.toolCallId === 'tc-skip-w')).toMatchObject({
      isError: true,
      output: { error: 'Skipped because user dismissed selection card', dismissed: true },
    });

    const fEntry = entriesAfterW.find(
      (e) => e.kind === 'send-message' && (e as { message?: { type?: string } }).message?.type === 'user-form',
    );
    expect(fEntry).toBeTruthy();

    await client.request('POST', '/api/dismissUserForm', { body: { agentId: 'main', entryId: fEntry!.id } });
    await server.kernel.drainAgent('main');
    await waitFor(() => llmCalls, (n) => n >= 3);

    expect(fs.existsSync(path.join(wsDir, 'should-not-write-form.txt'))).toBe(false);
    const entriesAfterF = server.db.getTranscriptTail('main', undefined, 100).entries;
    expect(entriesAfterF.find((e) => e.kind === 'tool-call' && e.toolCallId === 'tc-skip-f')).toMatchObject({
      status: 'error',
    });
    expect(entriesAfterF.find((e) => e.kind === 'tool-result' && e.toolCallId === 'tc-skip-f')).toMatchObject({
      isError: true,
      output: { error: 'Skipped because user dismissed selection card', dismissed: true },
    });
  });

  it('P1-2: requires dist/doc-extract-worker.mjs in archive/applyHostBundle/Dockerfile, handles flat & symlinked argv[1], and resolves symlinked doc-extract-worker.mjs', async () => {
    // 1. Dockerfile checks both cli.standalone.mjs and doc-extract-worker.mjs
    const dockerfile = fs.readFileSync(path.join(HOST_DIR, 'Dockerfile'), 'utf8');
    expect(dockerfile).toContain('! -f "$PKG/dist/doc-extract-worker.mjs"');

    // 2. findExtractedHostRoot & applyHostBundle reject archive missing dist/doc-extract-worker.mjs
    const stagingMissing = makeTempDir('rokbot-w54-stage-');
    fs.mkdirSync(path.join(stagingMissing, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(stagingMissing, 'dist', 'cli.standalone.mjs'), '// cli\n');
    expect(findExtractedHostRoot(stagingMissing)).toBeNull();

    const incompleteArchive = buildTarGz([
      { name: 'package.json', content: JSON.stringify({ name: '@rokbot/host', version: '1.2.3' }) },
      { name: 'dist/cli.standalone.mjs', content: '// cli only\n' },
    ]);
    const incompleteSha = createHash('sha256').update(incompleteArchive).digest('hex');
    const dataDir0 = makeTempDir('rokbot-w54-data0-');
    const db0 = new HostDatabase(dataDir0);
    cleanups.push(() => db0.close());
    await expect(
      applyHostBundle(
        dataDir0,
        {
          version: '1.2.3',
          downloadUrl: 'https://updates.example.com/host.tar.gz',
          archiveBuf: incompleteArchive,
          actualSha: incompleteSha,
        },
        { skipNpmInstall: true },
        { bus: new EventBus(db0), recordUpdate: () => undefined },
      ),
    ).rejects.toThrow(/doc-extract-worker\.mjs/);

    // 3. Valid archive with both bundles
    const validArchive = buildTarGz([
      { name: 'package.json', content: JSON.stringify({ name: '@rokbot/host', version: '1.2.4' }) },
      { name: 'dist/cli.standalone.mjs', content: '// updated cli 1.2.4\n' },
      { name: 'dist/doc-extract-worker.mjs', content: '// updated worker 1.2.4\n' },
    ]);
    const validSha = createHash('sha256').update(validArchive).digest('hex');

    const prevArgv1 = process.argv[1];
    const prevInstallEnv = process.env.ROKBOT_HOST_INSTALL_DIR;
    delete process.env.ROKBOT_HOST_INSTALL_DIR;
    cleanups.push(() => {
      process.argv[1] = prevArgv1!;
      if (prevInstallEnv === undefined) delete process.env.ROKBOT_HOST_INSTALL_DIR;
      else process.env.ROKBOT_HOST_INSTALL_DIR = prevInstallEnv;
    });

    // 3a. Flat argv[1]: <root>/flat-host/cli.standalone.mjs (dirname !== 'dist') -> installDir === <root>/flat-host (NOT <root>)
    const flatRoot = makeTempDir('rokbot-w54-flat-');
    const flatInstall = path.join(flatRoot, 'flat-host');
    fs.mkdirSync(flatInstall, { recursive: true });
    const flatArgv1 = path.join(flatInstall, 'cli.standalone.mjs');
    fs.writeFileSync(flatArgv1, '// flat cli\n');
    process.argv[1] = flatArgv1;

    const flatData = makeTempDir('rokbot-w54-flatdata-');
    const flatDb = new HostDatabase(flatData);
    cleanups.push(() => flatDb.close());
    const flatRes = await applyHostBundle(
      flatData,
      {
        version: '1.2.4',
        downloadUrl: 'https://updates.example.com/host.tar.gz',
        archiveBuf: validArchive,
        actualSha: validSha,
      },
      { skipNpmInstall: true },
      { bus: new EventBus(flatDb), recordUpdate: () => undefined },
    );
    expect(flatRes.installDir).toBe(fs.realpathSync(flatInstall));
    expect(fs.existsSync(path.join(flatRoot, 'dist', 'cli.standalone.mjs'))).toBe(false);
    expect(fs.readFileSync(path.join(flatInstall, 'dist', 'doc-extract-worker.mjs'), 'utf8')).toBe(
      '// updated worker 1.2.4\n',
    );

    // 3b. Symlinked argv[1]: <bin>/rokbot-host -> <realApp>/dist/cli.standalone.mjs -> installDir === <realApp>
    const symRoot = makeTempDir('rokbot-w54-sym-');
    const realApp = path.join(symRoot, 'real-app');
    const binDir = path.join(symRoot, 'bin');
    fs.mkdirSync(path.join(realApp, 'dist'), { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    const realCli = path.join(realApp, 'dist', 'cli.standalone.mjs');
    const realWorker = path.join(realApp, 'dist', 'doc-extract-worker.mjs');
    fs.writeFileSync(realCli, '// real cli\n');
    fs.writeFileSync(realWorker, '// real worker\n');
    const symCli = path.join(binDir, 'rokbot-host');
    fs.symlinkSync(realCli, symCli);
    process.argv[1] = symCli;

    const symData = makeTempDir('rokbot-w54-symdata-');
    const symDb = new HostDatabase(symData);
    cleanups.push(() => symDb.close());
    const symRes = await applyHostBundle(
      symData,
      {
        version: '1.2.4',
        downloadUrl: 'https://updates.example.com/host.tar.gz',
        archiveBuf: validArchive,
        actualSha: validSha,
      },
      { skipNpmInstall: true },
      { bus: new EventBus(symDb), recordUpdate: () => undefined },
    );
    expect(symRes.installDir).toBe(fs.realpathSync(realApp));
    expect(fs.readFileSync(realCli, 'utf8')).toBe('// updated cli 1.2.4\n');
    expect(fs.readFileSync(realWorker, 'utf8')).toBe('// updated worker 1.2.4\n');

    // 4. resolveDocExtractWorkerSpec resolves through a symlinked cli.standalone.mjs to the real target's doc-extract-worker.mjs
    const spec = await resolveDocExtractWorkerSpec(symCli);
    expect(spec).toEqual({
      type: 'file',
      filePath: fs.realpathSync(realWorker),
    });
  });

  it('P2: issueUiTicket bounds Engine.tickets to MAX_UI_TICKETS (1024), purging expired tickets first and evicting oldest insertion-order entries', () => {
    expect(MAX_UI_TICKETS).toBe(1024);

    const dbDir = makeTempDir('rokbot-w54-tickets-');
    const db = new HostDatabase(dbDir);
    cleanups.push(() => db.close());
    const engine = getPluginEngine(db);
    engine.installPlugin({ pluginId: 'agy-remote' });

    const ticketsMap = new Map<string, UiTicketEntry>();
    const start = 1_700_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);

    // 1. Expired entries are purged before live eviction kicks in
    const expired1 = issueUiTicket(ticketsMap, 'agy-remote', 'u-exp-1');
    const liveKeep = issueUiTicket(ticketsMap, 'agy-remote', 'u-live-keep');
    clock.mockReturnValue(start + 4 * 60_000);
    // Advance past expired1's 5m TTL while keeping a newer ticket live
    const newer = issueUiTicket(ticketsMap, 'agy-remote', 'u-newer');
    ticketsMap.get(expired1.ticket)!.expiresAtMs = start + 60_000;
    expect(ticketsMap.size).toBe(3);

    clock.mockReturnValue(start + 2 * 60_000);
    // Fill up to MAX_UI_TICKETS total live entries (including liveKeep and newer; expired1 should be purged)
    const issuedLive: string[] = [liveKeep.ticket, newer.ticket];
    while (ticketsMap.size < MAX_UI_TICKETS) {
      const { ticket } = issueUiTicket(ticketsMap, 'agy-remote', 'u-fill');
      issuedLive.push(ticket);
    }
    expect(ticketsMap.size).toBe(MAX_UI_TICKETS);
    expect(ticketsMap.has(expired1.ticket)).toBe(false);
    expect(ticketsMap.has(liveKeep.ticket)).toBe(true);

    // 2. Issuing 5 more live tickets beyond MAX_UI_TICKETS evicts the oldest 5 insertion-order tickets
    const extra: string[] = [];
    for (let i = 0; i < 5; i++) {
      extra.push(issueUiTicket(ticketsMap, 'agy-remote', `u-extra-${i}`).ticket);
    }
    expect(ticketsMap.size).toBe(MAX_UI_TICKETS);
    for (let i = 0; i < 5; i++) {
      expect(ticketsMap.has(issuedLive[i]!)).toBe(false);
      expect(verifyUiTicketDetails(ticketsMap, 'agy-remote', issuedLive[i]!)).toBeNull();
    }
    for (const t of extra) {
      expect(verifyUiTicketDetails(ticketsMap, 'agy-remote', t)).not.toBeNull();
    }

    // 3. Engine.issueUiTicket honors the same bound
    for (let i = 0; i < MAX_UI_TICKETS + 10; i++) {
      engine.issueUiTicket('agy-remote', 'alice');
    }
    const internalTickets = (engine as unknown as { tickets: Map<string, UiTicketEntry> }).tickets;
    expect(internalTickets.size).toBe(MAX_UI_TICKETS);
  });
});
