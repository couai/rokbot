import http from 'node:http';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostServer } from '../src/server/app.js';

function makeTarHeader(name: string, size: number, typeFlag = '0'): Buffer {
  const hdr = Buffer.alloc(512, 0);
  hdr.write(name, 0, Math.min(name.length, 100), 'utf8');
  hdr.write('0000755\0', 100, 'ascii');
  hdr.write('0000000\0', 108, 'ascii');
  hdr.write('0000000\0', 116, 'ascii');
  hdr.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  hdr.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 'ascii');
  hdr.write('        ', 148, 'ascii');
  hdr.write(typeFlag, 156, 'ascii');
  hdr.write('ustar\0', 257, 'ascii');
  hdr.write('00', 263, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i]!;
  hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return hdr;
}

function buildTarGz(files: Record<string, string>): Buffer {
  const chunks: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const body = Buffer.from(content, 'utf8');
    chunks.push(makeTarHeader(name, body.length, '0'));
    chunks.push(body);
    const pad = (512 - (body.length % 512)) % 512;
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks));
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('R77: streamingReplies default OFF, seamless Host self-update, and remote desktop update center', () => {
  it('defaults streamingReplies to false and allows users to toggle it on', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r77-stream-'));
    const server = new HostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    const initial = server.db.getHostSettings(admin.id);
    expect(initial.streamingReplies).toBe(false);

    const toggledOn = server.db.setHostSettings(admin.id, 'admin', { streamingReplies: true });
    expect(toggledOn.settings.streamingReplies).toBe(true);
    expect(toggledOn.userScopedOnly).toBe(true);

    const toggledOff = server.db.setHostSettings(admin.id, 'admin', { streamingReplies: false });
    expect(toggledOff.settings.streamingReplies).toBe(false);

    // Buffered non-streaming path: run a prompt and verify no partial streaming=true assistant entries emitted
    server.db.setHostSettings(admin.id, 'admin', { streamingReplies: false });
    const streamedAssistantSnapshots: boolean[] = [];
    const origPublish = server.bus.publish.bind(server.bus);
    const spy = vi.spyOn(server.bus, 'publish').mockImplementation((channel, payload, scope) => {
      if (channel === 'transcript') {
        const p = payload as { entry?: { kind?: string; streaming?: boolean; isStreaming?: boolean; role?: string } };
        if (p.entry?.kind === 'send-message' && p.entry.role !== 'user') {
          streamedAssistantSnapshots.push(Boolean(p.entry.streaming || p.entry.isStreaming));
        }
      }
      return origPublish(channel, payload, scope);
    });
    try {
      server.kernel.sendPrompt({
        agentId: 'main',
        userId: admin.id,
        clientNonce: `r77-${Date.now()}`,
        prompt: 'hello buffered',
      });
      await new Promise<void>((resolve) => {
        const deadline = Date.now() + 4000;
        const tick = () => {
          if (streamedAssistantSnapshots.length > 0 || Date.now() > deadline) {
            resolve();
            return;
          }
          setTimeout(tick, 40);
        };
        tick();
      });
      expect(streamedAssistantSnapshots.length).toBeGreaterThan(0);
      expect(streamedAssistantSnapshots.every((v) => v === false)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('supports admin-only Host self-update, overview, and remote desktop update command lifecycle', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r77-upd-'));
    const installDir = path.join(dir, 'host-install');
    fs.mkdirSync(path.join(installDir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(installDir, 'dist', 'cli.standalone.mjs'), '// old host\n');
    fs.writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name: '@rokbot/host', version: '0.1.0', dependencies: {} }));

    const sentinelDataFile = path.join(dir, 'keep-me.txt');
    fs.writeFileSync(sentinelDataFile, 'preserve-data');

    const bundle = buildTarGz({
      'rokbot-host-v9.9.9/dist/cli.standalone.mjs': '// new host 9.9.9\n',
      'rokbot-host-v9.9.9/dist/doc-extract-worker.mjs': '// worker\n',
      'rokbot-host-v9.9.9/package.json': JSON.stringify({ name: '@rokbot/host', version: '9.9.9', dependencies: {} }),
      'rokbot-host-v9.9.9/web-dist/index.html': '<html><body>web 9.9.9</body></html>',
    });
    const bundleSha = createHash('sha256').update(bundle).digest('hex');

    let upstreamBase = '';
    const upstream = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (u.pathname === '/host.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          version: '9.9.9',
          versionName: '9.9.9',
          sha256: bundleSha,
          downloadUrl: `${upstreamBase}/rokbot-host-v9.9.9.tar.gz`,
          releaseNotes: 'Seamless Host 9.9.9',
        }));
        return;
      }
      if (u.pathname === '/rokbot-host-v9.9.9.tar.gz') {
        res.writeHead(200, { 'Content-Type': 'application/gzip' });
        res.end(bundle);
        return;
      }
      if (u.pathname === '/win.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, version: '2.0.0', versionName: '2.0.0', downloadUrl: `${upstreamBase}/win.exe` }));
        return;
      }
      if (u.pathname === '/web.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, version: '9.9.9', versionName: '9.9.9', downloadUrl: `${upstreamBase}/web.tar.gz` }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const uAddr = upstream.address() as { port: number };
    upstreamBase = `http://127.0.0.1:${uAddr.port}`;

    let restartCalledWith: { version: string; previousVersion: string | null; installDir: string } | null = null;
    process.env.ROKBOT_HOST_INSTALL_DIR = installDir;

    const server = new HostServer({
      dataDir: dir,
      port: 0,
      forceDemoLlm: true,
      allowPrivateUpdateUpstream: true,
      onHostUpdatedRestart: (info) => {
        restartCalledWith = info;
      },
    });
    await server.start(false);
    cleanups.push(async () => {
      delete process.env.ROKBOT_HOST_INSTALL_DIR;
      await server.stop();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const adminUser = server.auth.createUser({ username: 'admin', displayName: 'Admin', password: 'password123', role: 'admin' });
    const memberUser = server.auth.createUser({ username: 'mem', displayName: 'Member', password: 'password123', role: 'member' });
    const adminLogin = server.auth.login(
      { deviceName: 'adm', platform: 'web', username: adminUser.username, password: 'password123' },
      server.url,
      '127.0.0.1',
    );
    const memberLogin = server.auth.login(
      { deviceName: 'mem', platform: 'web', username: memberUser.username, password: 'password123' },
      server.url,
      '127.0.0.1',
    );

    const req = async (method: string, urlPath: string, token: string, body?: unknown) => {
      const r = await fetch(`${server.url}${urlPath}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: r.status, body: (await r.json()) as Record<string, any> };
    };

    server.updates.updateConfig({ upstreamBaseUrl: upstreamBase });

    // Register a desktop computer
    const reg = await req('POST', '/local/computers/register', adminLogin.token, {
      id: 'pc-win-1',
      label: 'Office PC',
      platform: 'win32',
      appVersion: '1.0.0',
      updateChannel: 'update',
    });
    expect(reg.status).toBe(201);
    expect(reg.body.computer.appVersion).toBe('1.0.0');

    // Member is blocked (403)
    expect((await req('GET', '/local/updates/overview', memberLogin.token)).status).toBe(403);
    expect((await req('POST', '/local/updates/apply-host', memberLogin.token)).status).toBe(403);
    expect((await req('POST', '/local/updates/computers/pc-win-1/apply', memberLogin.token)).status).toBe(403);

    // Admin overview includes host, web, and registered desktop
    const ov = await req('GET', '/local/updates/overview?refresh=1', adminLogin.token);
    expect(ov.status).toBe(200);
    expect(ov.body.host.latestVersion).toBe('9.9.9');
    expect(ov.body.host.updateAvailable).toBe(true);
    expect(ov.body.computers.find((c: any) => c.id === 'pc-win-1').latestVersion).toBe('2.0.0');
    expect(ov.body.computers.find((c: any) => c.id === 'pc-win-1').updateAvailable).toBe(true);

    // Admin triggers remote desktop update -> pending -> status progress -> completed on re-register
    const trig = await req('POST', '/local/updates/computers/pc-win-1/apply', adminLogin.token, { autoRestart: true });
    expect(trig.status).toBe(200);
    expect(trig.body.command.autoRestart).toBe(true);

    const pend = await req('GET', '/local/updates/computers/pc-win-1/pending', adminLogin.token);
    expect(pend.status).toBe(200);
    expect(pend.body.command.commandId).toBe(trig.body.command.commandId);

    const stat = await req('POST', '/local/updates/computers/pc-win-1/status', adminLogin.token, {
      state: 'downloading',
      progress: 45,
    });
    expect(stat.status).toBe(200);
    expect(stat.body.computer.updateProgress).toBe(45);

    const rereg = await req('POST', '/local/computers/register', adminLogin.token, {
      id: 'pc-win-1',
      label: 'Office PC',
      platform: 'win32',
      appVersion: '2.0.0',
    });
    expect(rereg.body.computer.updateState).toBe('up_to_date');

    // Admin triggers seamless Host self-update
    const hostUpd = await req('POST', '/local/updates/apply-host', adminLogin.token, {});
    expect(hostUpd.status).toBe(200);
    expect(hostUpd.body.version).toBe('9.9.9');
    expect(hostUpd.body.webUpdated).toBe(true);
    expect(hostUpd.body.seamless).toBe(true);
    expect(fs.readFileSync(path.join(installDir, 'dist', 'cli.standalone.mjs'), 'utf8')).toContain('9.9.9');
    expect(fs.readFileSync(sentinelDataFile, 'utf8')).toBe('preserve-data');

    await new Promise((r) => setTimeout(r, 450));
    expect(restartCalledWith?.version).toBe('9.9.9');
  });

  it('buffers whitespace-only streaming deltas so reasoning models never emit blank bubbles or replay whitespace into history', async () => {
    const calls: Array<{ messages: Array<{ role: string; content: unknown; tool_calls?: unknown }> }> = [];
    let callIdx = 0;
    const mockServer = http.createServer(async (req, res) => {
      if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
        res.writeHead(404);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(ch as Buffer);
      calls.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      callIdx += 1;

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      if (callIdx === 1) {
        res.write(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: 'Let me check...' }, finish_reason: null }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '\n\n' }, finish_reason: null }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_ws_1', type: 'function', function: { name: 'list_subagents', arguments: '{}' } },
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
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '\n\n' }, finish_reason: null }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Real answer' }, finish_reason: null }] })}\n\n`,
        );
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const addr = mockServer.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r77-ws-'));
    const server = new HostServer({ dataDir: dir, port: 0, forceDemoLlm: false });
    const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    server.db.setHostSettings(admin.id, 'admin', { streamingReplies: true });
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'MockProvider', apiFormat: 'openai', baseUrl, apiKey: 'sk-mock-key-1234' }],
        profiles: [
          {
            id: 'prof-mock',
            name: 'MockM',
            providerId: 'p-mock',
            model: 'mock-deepseek',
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
    server.db.setHostSettings(admin.id, 'admin', { streamingReplies: true });
    cleanups.push(async () => {
      await server.stop();
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const agentId = 'main';
    server.kernel.sendPrompt({
      agentId,
      userId: admin.id,
      clientNonce: `ws-test-${Date.now()}`,
      prompt: '进展如何',
    });
    await server.kernel.drainAgent(agentId);

    const rows = server.db.db
      .prepare("SELECT payload_json FROM transcript_entries WHERE agent_id = ? AND kind = 'send-message' ORDER BY seq ASC")
      .all(agentId) as Array<{ payload_json: string }>;
    const assistantTexts = rows
      .map((r) => JSON.parse(r.payload_json) as { message?: { type?: string; content?: string } })
      .filter((p) => p.message?.type === 'text')
      .map((p) => String(p.message?.content ?? ''));

    expect(assistantTexts).toEqual(['Real answer']);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    const replayedAssistant = calls[1]!.messages.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
    expect(replayedAssistant).toBeDefined();
    expect(replayedAssistant?.content ?? '').toBe('');
  });

  it('flushes complete pre-tool kickoff text immediately on tool-call-start even when streamingReplies is false', async () => {
    let step = 0;
    let toolCallStartSentAt = 0;
    let toolCallDoneAt = 0;
    const mockServer = http.createServer(async (req, res) => {
      for await (const _ of req) { /* drain */ }
      step += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (step === 1) {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Checking workspace files.' }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_pre_1', type: 'function', function: { name: 'box_list_files', arguments: '' } }] }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] }, finish_reason: null }] })}\n\n`);
        toolCallStartSentAt = Date.now();
        await new Promise((r) => setTimeout(r, 350));
        toolCallDoneAt = Date.now();
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"."}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' }] })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 10 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const addr = mockServer.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r77-pretool-'));
    const server = new HostServer({ dataDir: dir, port: 0, forceDemoLlm: false, boxMode: 'host', hostBoxWorkspaceDir: dir });
    const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    server.db.setHostSettings(admin.id, 'admin', { streamingReplies: false });
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'MockProvider', apiFormat: 'openai', baseUrl, apiKey: 'sk-mock-key-1234' }],
        profiles: [{ id: 'prof-mock', name: 'MockM', providerId: 'p-mock', model: 'mock-gpt', contextWindowTokens: 128_000 }],
        defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const published: Array<{ at: number; content: string; streaming: boolean }> = [];
    const origPublish = server.bus.publish.bind(server.bus);
    const spy = vi.spyOn(server.bus, 'publish').mockImplementation((channel, payload, scope) => {
      if (channel === 'transcript') {
        const p = payload as { entry?: { kind?: string; streaming?: boolean; message?: { content?: string } } };
        if (p.entry?.kind === 'send-message') {
          published.push({
            at: Date.now(),
            content: String(p.entry.message?.content ?? ''),
            streaming: Boolean(p.entry.streaming),
          });
        }
      }
      return origPublish(channel, payload, scope);
    });

    try {
      server.kernel.sendPrompt({
        agentId: 'main',
        userId: admin.id,
        clientNonce: `pretool-${Date.now()}`,
        prompt: 'list files',
      });
      await server.kernel.drainAgent('main');
      expect(published.every((p) => p.streaming === false)).toBe(true);
      const kickoff = published.find((p) => p.content === 'Checking workspace files.');
      expect(kickoff).toBeDefined();
      expect(kickoff!.at).toBeLessThan(toolCallDoneAt);
      expect(kickoff!.at - toolCallStartSentAt).toBeLessThan(120);
      expect(published.filter((p) => p.content === 'Checking workspace files.')).toHaveLength(1);
      expect(published.map((p) => p.content)).toEqual(['Checking workspace files.', 'Done.']);
    } finally {
      spy.mockRestore();
    }
  });

  it('ignores empty delta.tool_calls arrays, skips pre-tool flush for SendToUser, and keeps paused text-only replies single-entry', async () => {
    let step = 0;
    const mockServer = http.createServer(async (req, res) => {
      for await (const _ of req) { /* drain */ }
      step += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (step === 1) {
        // Relay sends empty tool_calls: [] on content/think chunks — must not finish ThinkTagSplitter prematurely.
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '<think>secret', tool_calls: [] }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: ' thought</think>Checking now.', tool_calls: [] }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_send_1', type: 'function', function: { name: 'SendToUser', arguments: '' } }] }, finish_reason: null }] })}\n\n`);
        await new Promise((r) => setTimeout(r, 80));
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"content":"Direct via SendToUser.","end_turn":true}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`);
      } else {
        // Paused multi-sentence text-only reply must still publish once at completion when streamingReplies is false.
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'First sentence.' }, finish_reason: null }] })}\n\n`);
        await new Promise((r) => setTimeout(r, 160));
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: ' Second sentence.' }, finish_reason: 'stop' }] })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 40, completion_tokens: 10 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const addr = mockServer.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r77-guard-'));
    const server = new HostServer({ dataDir: dir, port: 0, forceDemoLlm: false, boxMode: 'host', hostBoxWorkspaceDir: dir });
    const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    server.db.setHostSettings(admin.id, 'admin', { streamingReplies: false });
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'MockProvider', apiFormat: 'openai', baseUrl, apiKey: 'sk-mock-key-1234' }],
        profiles: [{ id: 'prof-mock', name: 'MockM', providerId: 'p-mock', model: 'mock-gpt', contextWindowTokens: 128_000 }],
        defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const published: Array<{ type: string; content: string; streaming: boolean }> = [];
    const origPublish = server.bus.publish.bind(server.bus);
    const spy = vi.spyOn(server.bus, 'publish').mockImplementation((channel, payload, scope) => {
      if (channel === 'transcript') {
        const p = payload as { type?: string; entry?: { kind?: string; streaming?: boolean; message?: { content?: string } } };
        if (p.entry?.kind === 'send-message') {
          published.push({
            type: String(p.type ?? ''),
            content: String(p.entry.message?.content ?? ''),
            streaming: Boolean(p.entry.streaming),
          });
        }
      }
      return origPublish(channel, payload, scope);
    });

    try {
      server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, clientNonce: `g1-${Date.now()}`, prompt: 'turn 1' });
      await server.kernel.drainAgent('main');
      expect(published).toEqual([{ type: 'appended', content: 'Direct via SendToUser.', streaming: false }]);

      published.length = 0;
      server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, clientNonce: `g2-${Date.now()}`, prompt: 'turn 2' });
      await server.kernel.drainAgent('main');
      expect(published).toEqual([{ type: 'appended', content: 'First sentence. Second sentence.', streaming: false }]);
    } finally {
      spy.mockRestore();
    }
  });

  it('transitions streaming pre-tool kickoff to streaming: false on tool start and emits ephemeral tool-progress without DB persistence', async () => {
    let step = 0;
    let toolStartSentAt = 0;
    let toolDoneAt = 0;
    const mockServer = http.createServer(async (req, res) => {
      for await (const _ of req) { /* drain */ }
      step += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (step === 1) {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Checking files.' }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_s_1', type: 'function', function: { name: 'box_list_files', arguments: '' } }] }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] }, finish_reason: null }] })}\n\n`);
        toolStartSentAt = Date.now();
        await new Promise((r) => setTimeout(r, 250));
        toolDoneAt = Date.now();
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"."}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'All clear.' }, finish_reason: 'stop' }] })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 40, completion_tokens: 10 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const addr = mockServer.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r77-stream-pretool-'));
    const server = new HostServer({ dataDir: dir, port: 0, forceDemoLlm: false, boxMode: 'host', hostBoxWorkspaceDir: dir });
    const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'MockProvider', apiFormat: 'openai', baseUrl, apiKey: 'sk-mock-key-1234' }],
        profiles: [{ id: 'prof-mock', name: 'MockM', providerId: 'p-mock', model: 'mock-gpt', contextWindowTokens: 128_000 }],
        defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
    await server.start(false);
    server.db.setHostSettings(admin.id, 'admin', { streamingReplies: true });
    cleanups.push(async () => {
      await server.stop();
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const events: Array<{ at: number; type: string; kind: string; streaming?: boolean; ephemeral?: boolean; toolName?: string; content?: string }> = [];
    const origPublish = server.bus.publish.bind(server.bus);
    const spy = vi.spyOn(server.bus, 'publish').mockImplementation((channel, payload, scope) => {
      if (channel === 'transcript') {
        const p = payload as {
          type?: string;
          entry?: { kind?: string; streaming?: boolean; ephemeral?: boolean; toolName?: string; message?: { content?: string } };
        };
        if (p.entry?.kind === 'send-message' || p.entry?.kind === 'tool-progress' || p.entry?.kind === 'reasoning') {
          events.push({
            at: Date.now(),
            type: String(p.type ?? ''),
            kind: String(p.entry.kind),
            streaming: p.entry.streaming,
            ephemeral: p.entry.ephemeral,
            toolName: p.entry.toolName,
            content: p.entry.message?.content,
          });
        }
      }
      return origPublish(channel, payload, scope);
    });

    try {
      server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, clientNonce: `sp-${Date.now()}`, prompt: 'check files' });
      await server.kernel.drainAgent('main');
      const finalizedKickoff = events.find((e) => e.kind === 'send-message' && e.content === 'Checking files.' && e.streaming === false);
      expect(finalizedKickoff).toBeDefined();
      expect(finalizedKickoff!.at).toBeLessThan(toolDoneAt);
      expect(finalizedKickoff!.at - toolStartSentAt).toBeLessThan(150);

      // tool-progress is not emitted after visible kickoff was already sent; test pure tool-start without prior text too:
      events.length = 0;
      step = 0;
      const mock2 = http.createServer(async (req, res) => {
        for await (const _ of req) { /* drain */ }
        step += 1;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (step === 1) {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_p_1', type: 'function', function: { name: 'box_list_files', arguments: '{"path":"."}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' }] })}\n\n`);
        }
        res.write('data: [DONE]\n\n');
        res.end();
      });
      await new Promise<void>((resolve) => mock2.listen(0, '127.0.0.1', resolve));
      const addr2 = mock2.address() as { port: number };
      server.db.saveModelConfig(
        {
          version: 1,
          providers: [{ id: 'p-mock', name: 'MockProvider', apiFormat: 'openai', baseUrl: `http://127.0.0.1:${addr2.port}/v1`, apiKey: 'sk-mock-key-1234' }],
          profiles: [{ id: 'prof-mock', name: 'MockM', providerId: 'p-mock', model: 'mock-gpt', contextWindowTokens: 128_000 }],
          defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
          botRoutes: {},
          scenarioRoutes: {},
        },
        'ok',
        null,
      );
      try {
        server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, clientNonce: `tp-${Date.now()}`, prompt: 'silent start' });
        await server.kernel.drainAgent('main');
      } finally {
        await new Promise<void>((resolve) => mock2.close(() => resolve()));
      }
      const progEvents = events.filter((e) => e.kind === 'tool-progress');
      expect(progEvents).toHaveLength(1);
      expect(progEvents[0]).toMatchObject({ type: 'appended', kind: 'tool-progress', ephemeral: true, streaming: true, toolName: 'box_list_files' });
      const dbRows = server.db.getTranscriptTail('main', undefined, 50).entries;
      expect(dbRows.some((r) => (r.kind as string) === 'tool-progress')).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('emits completed OpenAI tool calls mid-stream on index advance and finish_reason without double emission', async () => {
    const { createOpenAiChatProvider } = await import('../src/kernel/providers/openai-chat.js');
    const provider = createOpenAiChatProvider(
      { id: 'p1', name: 'P1', apiFormat: 'openai', baseUrl: 'https://p1.invalid/v1', apiKey: 'k' },
      async () => {
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c0', function: { name: 'box_read_file', arguments: '{"path":"a"}' } }] }, finish_reason: null }] })}\n\n`));
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: 'c1', function: { name: 'box_read_file', arguments: '{"path":"b"}' } }] }, finish_reason: null }] })}\n\n`));
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`));
            controller.enqueue(enc.encode('data: [DONE]\n\n'));
            controller.close();
          },
        });
        return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
      },
    );
    const seen: Array<{ type: string; id?: string; args?: Record<string, unknown> }> = [];
    for await (const ev of provider.stream({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })) {
      seen.push({
        type: ev.type,
        ...(ev.type === 'tool-call' ? { id: ev.call.id, args: ev.call.arguments } : {}),
      });
    }
    expect(seen.filter((e) => e.type === 'tool-call').map((e) => e.id)).toEqual(['c0', 'c1']);
    expect(seen.at(-1)?.type).toBe('done');
  });

  it('defers interleaved incomplete and out-of-order OpenAI tool calls until complete and ordered', async () => {
    const { createOpenAiChatProvider } = await import('../src/kernel/providers/openai-chat.js');
    const mkStream = (chunks: unknown[]) =>
      createOpenAiChatProvider(
        { id: 'p-order', name: 'PO', apiFormat: 'openai', baseUrl: 'https://p1.invalid/v1', apiKey: 'k' },
        async () => {
          const enc = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              for (const c of chunks) {
                controller.enqueue(enc.encode(`data: ${JSON.stringify(c)}\n\n`));
              }
              controller.enqueue(enc.encode('data: [DONE]\n\n'));
              controller.close();
            },
          });
          return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
        },
      );

    // Interleaved: index 0 incomplete -> index 1 complete -> index 0 completes
    const interleaved = mkStream([
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c0', function: { name: 'box_read_file', arguments: '{"path":' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: 'c1', function: { name: 'box_read_file', arguments: '{"path":"1"}' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"file"}' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    ]);
    const calls1: Array<{ id: string; arguments: Record<string, unknown> }> = [];
    for await (const ev of interleaved.stream({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })) {
      if (ev.type === 'tool-call') calls1.push({ id: ev.call.id, arguments: ev.call.arguments });
    }
    expect(calls1).toEqual([
      { id: 'c0', arguments: { path: 'file' } },
      { id: 'c1', arguments: { path: '1' } },
    ]);

    // Out-of-order arrival (1, 2, 0) emits in strict 0, 1, 2 order
    const reordered = mkStream([
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: 'c1', function: { name: 'box_read_file', arguments: '{"path":"b"}' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 2, id: 'c2', function: { name: 'box_read_file', arguments: '{"path":"c"}' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c0', function: { name: 'box_read_file', arguments: '{"path":"a"}' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    ]);
    const calls2: string[] = [];
    for await (const ev of reordered.stream({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })) {
      if (ev.type === 'tool-call') calls2.push(ev.call.id);
    }
    expect(calls2).toEqual(['c0', 'c1', 'c2']);
  });

  it('retains transient retry and fallback when a tool-only OpenAI stream disconnects after early tool emission', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-speculative-retry-'));
    let attempts = 0;
    const mock = http.createServer(async (req, res) => {
      for await (const _ of req) { /* drain */ }
      attempts += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (attempts === 1) {
        // Emit complete tool 0, start tool 1 so decoder flushes tool 0 early, then drop the socket mid-stream.
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_drop_0', type: 'function', function: { name: 'box_list_files', arguments: '{"path":"."}' } }] }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: 'call_drop_1', type: 'function', function: { name: 'box_list_files', arguments: '{"pa' } }] }, finish_reason: null }] })}\n\n`);
        req.socket.destroy();
        return;
      }
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Recovered cleanly.' }, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
    await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
    const addr = mock.address() as { port: number };
    const server = new HostServer({ dataDir: dir, port: 0, forceDemoLlm: false, boxMode: 'host', hostBoxWorkspaceDir: dir });
    cleanups.push(async () => {
      await server.stop();
      await new Promise<void>((resolve) => mock.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-drop', name: 'DropProvider', apiFormat: 'openai', baseUrl: `http://127.0.0.1:${addr.port}/v1`, apiKey: 'sk-mock-key-1234' }],
        profiles: [{ id: 'prof-drop', name: 'DropM', providerId: 'p-drop', model: 'mock-gpt', contextWindowTokens: 128_000 }],
        defaultRoute: { profileId: 'prof-drop', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
    await server.start(false);
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, clientNonce: `sr-${Date.now()}`, prompt: 'list workspace' });
    await server.kernel.drainAgent('main');
    const tail = server.db.getTranscriptTail('main', undefined, 50).entries;
    const msgs = tail.filter((e) => e.kind === 'send-message').map((e) => (e as { message?: { content?: string } }).message?.content);
    expect(msgs).toContain('Recovered cleanly.');
    expect(tail.some((e) => e.kind === 'tool-call' && (e as { name?: string }).name === 'box_list_files')).toBe(false);
    expect(attempts).toBe(2);
  });
});
