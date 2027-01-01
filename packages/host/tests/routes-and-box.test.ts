import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { HostHttpClient } from '@rokbot/protocol';
import { signWebhookHmac } from '../src/kernel/scheduler.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { uuid } from '../src/util/ids.js';

describe('Attachments, Model Fallback, Cron/Webhooks, Boxd Client, Voice WS', () => {
  let tmpDir: string;
  let server: HostServer;
  let token: string;
  let client: HostHttpClient;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-routes-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: false });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    const paired = server.auth.pair(
      { deviceName: 'Desktop', platform: 'desktop', clientDeviceId: 'desk-1', password: 'password123' },
      server.url,
    );
    token = paired.token;
    client = new HostHttpClient({ baseUrl: server.url, token });
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('supports chunked attachment upload/read, path traversal guard, and message deletion', async () => {
    const payload = Buffer.from('Hello chunked world! '.repeat(40), 'utf8');
    const mid = Math.floor(payload.length / 2);
    const uploadId = uuid();

    const p1 = await client.uploadAttachmentChunk({
      agentId: 'main',
      uploadId,
      filename: 'notes.txt',
      offset: 0,
      totalSize: payload.length,
      bytesBase64: payload.subarray(0, mid).toString('base64'),
    });
    expect(p1.committedPath).toBeUndefined();

    const p2 = await client.uploadAttachmentChunk({
      agentId: 'main',
      uploadId,
      filename: 'notes.txt',
      offset: mid,
      totalSize: payload.length,
      bytesBase64: payload.subarray(mid).toString('base64'),
    });
    expect(p2.committedPath).toBeTruthy();

    const readBack = await client.readAttachmentChunk('main', p2.committedPath!, 0, payload.length);
    expect(Buffer.from(readBack.bytesBase64, 'base64').toString('utf8')).toBe(payload.toString('utf8'));

    // Path traversal returns 403
    const trav = await fetch(`${server.url}/api/readAttachmentChunk`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', path: '/etc/../etc/passwd', offset: 0, length: 64 }),
    });
    expect(trav.status).toBe(403);

    // Send prompt with attachment and then delete messages via /local/messages/delete
    await client.sendPrompt({
      agentId: 'main',
      clientNonce: uuid(),
      prompt: 'check attachment',
      attachmentPaths: [p2.committedPath!],
      attachmentNames: ['notes.txt'],
    });
    await server.kernel.drainAgent('main');

    const listRes = await fetch(`${server.url}/local/messages?agentId=main`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const listJson = (await listRes.json()) as { messages: { id: string }[] };
    expect(listJson.messages.length).toBeGreaterThanOrEqual(2);

    const delRes = await fetch(`${server.url}/local/messages/delete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', ids: [listJson.messages[0]!.id] }),
    });
    expect(delRes.status).toBe(200);
    expect(((await delRes.json()) as { deletedIds: string[] }).deletedIds).toEqual([listJson.messages[0]!.id]);
  });

  it('routes primary/fallback OpenAI model and preserves write-only apiKeys', async () => {
    let primaryHits = 0;
    const mockUpstream = http.createServer((req, res) => {
      if (req.url === '/primary/chat/completions') {
        primaryHits += 1;
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'overloaded' } }));
        return;
      }
      if (req.url === '/fallback/chat/completions') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Fallback OK' }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 4 } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => mockUpstream.listen(0, '127.0.0.1', r));
    const port = (mockUpstream.address() as { port: number }).port;

    try {
      const putRes = await fetch(`${server.url}/local/model`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: 1,
          providers: [
            { id: 'p1', name: 'Primary', apiFormat: 'openai', baseUrl: `http://127.0.0.1:${port}/primary`, apiKey: 'sk-primary-secret' },
            { id: 'p2', name: 'Fallback', apiFormat: 'openai', baseUrl: `http://127.0.0.1:${port}/fallback`, apiKey: 'sk-fallback-secret' },
          ],
          profiles: [
            { id: 'prof1', name: 'P1', providerId: 'p1', model: 'gpt-p1' },
            { id: 'prof2', name: 'P2', providerId: 'p2', model: 'gpt-p2' },
          ],
          defaultRoute: {
            profileId: 'prof1',
            effort: 'default',
            fallbacks: [{ profileId: 'prof2', effort: 'default' }],
          },
          botRoutes: {},
          scenarioRoutes: {},
        }),
      });
      expect(putRes.status).toBe(200);
      const pub = (await putRes.json()) as { config: { providers: { apiKey?: string; hasApiKey?: boolean }[] } };
      expect(pub.config.providers[0]!.apiKey).toBeUndefined();
      expect(pub.config.providers[0]!.hasApiKey).toBe(true);

      await client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: 'test routing' });
      await server.kernel.drainAgent('main');

      expect(primaryHits).toBe(1);
      const tail = (await client.getAgentTranscriptTail({ id: 'main' })).entries;
      const reply = tail.find((e) => e.kind === 'send-message') as { message: { content: string } };
      expect(reply.message.content).toBe('Fallback OK');
    } finally {
      await new Promise<void>((r) => mockUpstream.close(() => r()));
    }
  });

  it('schedules cron automations and verifies HMAC-SHA256 inbound webhooks', async () => {
    const auto = (await client.request('POST', '/api/createAgentAutomation', {
      body: {
        id: 'main',
        automation: { name: 'Hourly Check', cron: '* * * * *', prompt: 'cron run check', enabled: true },
      },
    })) as { id: string; nextRunAt: number };
    expect(auto.id).toBeTruthy();
    expect(auto.nextRunAt).toBeGreaterThan(Date.now());

    // Force due in DB and tick scheduler
    server.db.db.prepare('UPDATE automations SET next_run_at_ms = ? WHERE id = ?').run(Date.now() - 1000, auto.id);
    const ran = await server.scheduler.tick();
    expect(ran).toBe(1);
    await server.kernel.drainAgent('main');

    const cred = (await client.request('POST', '/api/getAutomationWebhookCredential', {
      body: { id: 'main', automationId: auto.id },
    })) as { url: string; secret: string };

    const body = JSON.stringify({ trigger: 'ci' });
    const badHook = await fetch(`${server.url}${cred.url}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-signature-256': 'sha256=bad' },
      body,
    });
    expect(badHook.status).toBe(401);

    const sig = signWebhookHmac(cred.secret, body);
    const okHook = await fetch(`${server.url}${cred.url}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-signature-256': `sha256=${sig}` },
      body,
    });
    expect(okHook.status).toBe(200);
    await server.kernel.drainAgent('main');
  });

  it('talks to boxd (rokbot-box/v1) and handles realtime voice WebSocket', async () => {
    // 1. Mock boxd server implementing rokbot-box/v1
    const boxServer = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ protocol: 'rokbot-box/v1', ready: true }));
        return;
      }
      if (req.headers.authorization !== 'Bearer box-secret-token-12345678901234567890') {
        res.writeHead(401).end();
        return;
      }
      if (req.url === '/v1/exec' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'x-1', stdout: 'hi\n', stderr: '', stdoutBase64: false, stderrBase64: false, exitCode: 0, signal: null, timedOut: false, cancelled: false, truncated: false, durationMs: 2 }));
        return;
      }
      if (req.url === '/v1/forks' && req.method === 'POST') {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 1, port: 14001, display: ':11', vncToken: '11', cwd: '/home/box/forks/1', gui: true, createdAtMs: Date.now() }));
        return;
      }
      if (req.url === '/v1/files/write' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const b = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { data: string; sha256: string };
          const expected = createHash('sha256').update(Buffer.from(b.data, 'base64')).digest('hex');
          expect(b.sha256).toBe(expected);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ path: '/home/box/test.txt', written: Buffer.from(b.data, 'base64').length, sha256: expected }));
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => boxServer.listen(0, '127.0.0.1', r));
    const bPort = (boxServer.address() as { port: number }).port;

    try {
      const boxHost = createHostServer({
        dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-box-')),
        port: 0,
        boxExecUrl: `http://127.0.0.1:${bPort}`,
        boxWindowUrl: `http://127.0.0.1:${bPort}`,
        boxToken: 'box-secret-token-12345678901234567890',
      });
      boxHost.auth.setupFirstRun({ username: 'admin', password: 'password123' });
      await boxHost.start(false);

      const boxClient = boxHost.boxManager.getClientForAgent('main')!;
      const execOut = await boxClient.exec({ cmd: 'echo hi' });
      expect(execOut.stdout).toBe('hi\n');
      const writeOut = await boxClient.writeFileChunk({
        path: '/home/box/test.txt',
        offset: 0,
        data: Buffer.from('hello boxd').toString('base64'),
        truncate: true,
        final: true,
      });
      expect(writeOut.written).toBe(10);

      const boxStatus = await boxHost.boxManager.ensureBox('main');
      expect(boxStatus.state).toBe('running');
      expect(boxStatus.vncUrl).toContain('/vnc/desktop/vnc.html');

      const vncRes = await fetch(`${boxHost.url}${boxStatus.vncUrl}`);
      expect(vncRes.status).toBe(503);
      expect(vncRes.headers.get('x-rokbot-vnc-error')).toBe('vnc_not_configured');
      await boxHost.stop();
    } finally {
      await new Promise<void>((r) => boxServer.close(() => r()));
    }

    // 2. Voice WebSocket session + JSON realtime events
    const vsRes = await fetch(`${server.url}/local/voice/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', audioProcessing: 'native-aec-v1' }),
    });
    expect(vsRes.status).toBe(200);
    const vs = (await vsRes.json()) as { clientSecret: string; websocketUrl: string };
    expect(vs.clientSecret).toHaveLength(43);

    const events: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(vs.websocketUrl, [`xai-client-secret.${vs.clientSecret}`]);
      ws.on('error', reject);
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8')) as { type: string };
        events.push(msg.type);
        if (msg.type === 'conversation.created') {
          ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: Buffer.alloc(320).toString('base64') }));
          ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
        }
        if (msg.type === 'response.done') {
          ws.close();
          resolve();
        }
      });
    });
    expect(events).toContain('session.created');
    expect(events).toContain('response.audio.delta');
    expect(events).toContain('response.done');
  });
});
