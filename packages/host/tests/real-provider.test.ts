import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { uuid } from '../src/util/ids.js';

describe('Real Provider Sync, Test & Live Routing (OpenAI Chat, OpenAI Responses, Anthropic Messages)', () => {
  let tmpDir: string;
  let server: HostServer;
  let token: string;
  let adminCookie: string;
  let client: HostHttpClient;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-real-prov-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: false });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    const loginRes = await fetch(`${server.url}/admin/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'password123' }),
    });
    adminCookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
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

  it('syncs /models, tests inline & saved profiles across OpenAI Chat, OpenAI Responses, and Anthropic SSE, and routes live turns', async () => {
    const mock = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const body = bodyStr ? (JSON.parse(bodyStr) as Record<string, unknown>) : {};

      if (req.method === 'GET' && req.url === '/openai/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'gpt-4.1' }, { id: 'o4-mini' }] }));
        return;
      }

      if (req.method === 'POST' && req.url === '/openai/v1/chat/completions') {
        const msgs = (body.messages as { role: string }[]) ?? [];
        const hasTool = msgs.some((m) => m.role === 'tool');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (!hasTool && msgs.some((m) => String((m as { content?: string }).content ?? '').includes('calc'))) {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [{ index: 0, id: 'call_oai_1', type: 'function', function: { name: 'demo_calculator', arguments: '{"expression":"7*8"}' } }],
                  },
                },
              ],
            })}\n\n`,
          );
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 10 } })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: hasTool ? 'OpenAI Chat result 56' : 'OpenAI Chat Pong' } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 30, completion_tokens: 12 } })}\n\n`);
        }
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      if (req.method === 'POST' && req.url === '/responses/v1/responses') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Responses SSE OK"}\n\n');
        res.write('event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":18,"output_tokens":9}}}\n\n');
        res.end();
        return;
      }

      if (req.method === 'POST' && req.url === '/anthropic/v1/messages') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":25,"output_tokens":1}}}\n\n');
        res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n');
        res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Anthropic SSE OK"}}\n\n');
        res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
        res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":11}}\n\n');
        res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
        res.end();
        return;
      }

      if (req.method === 'POST' && req.url === '/fail/v1/chat/completions') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
        return;
      }

      res.writeHead(404).end();
    });
    await new Promise<void>((r) => mock.listen(0, '127.0.0.1', r));
    const port = (mock.address() as { port: number }).port;

    try {
      // 1. Inline tests for all 3 formats + failure case
      const testChat = await fetch(`${server.url}/admin/api/model/test`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiFormat: 'openai', baseUrl: `http://127.0.0.1:${port}/openai/v1`, apiKey: 'sk-oai', model: 'gpt-4.1' }),
      });
      const testChatJson = (await testChat.json()) as { ok: boolean; replyPreview: string; latencyMs: number };
      expect(testChatJson.ok).toBe(true);
      expect(testChatJson.replyPreview).toBe('OpenAI Chat Pong');
      expect(testChatJson.latencyMs).toBeGreaterThanOrEqual(0);

      const testResp = await fetch(`${server.url}/admin/api/model/test`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiFormat: 'openai-responses', baseUrl: `http://127.0.0.1:${port}/responses/v1`, apiKey: 'sk-oai', model: 'o4-mini' }),
      });
      expect(((await testResp.json()) as { replyPreview: string }).replyPreview).toBe('Responses SSE OK');

      const testAnt = await fetch(`${server.url}/admin/api/model/test`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiFormat: 'anthropic', baseUrl: `http://127.0.0.1:${port}/anthropic/v1`, apiKey: 'sk-ant', model: 'claude-sonnet-4-20250514' }),
      });
      expect(((await testAnt.json()) as { replyPreview: string }).replyPreview).toBe('Anthropic SSE OK');

      const testFail = await fetch(`${server.url}/admin/api/model/test`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiFormat: 'openai', baseUrl: `http://127.0.0.1:${port}/fail/v1`, apiKey: 'bad', model: 'gpt-4.1' }),
      });
      const failJson = (await testFail.json()) as { ok: boolean; statusCode: number; error: string };
      expect(failJson.ok).toBe(false);
      expect(failJson.statusCode).toBe(401);
      expect(failJson.error).toContain('Invalid API key');

      // 2. Save real OpenAI provider + profile as defaultRoute & sync /models
      const putRes = await fetch(`${server.url}/admin/api/model`, {
        method: 'PUT',
        headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: 1,
          providers: [
            { id: 'prov-oai', name: 'OpenAI Mock', apiFormat: 'openai', baseUrl: `http://127.0.0.1:${port}/openai/v1`, apiKey: 'sk-live-1' },
            { id: 'prov-ant', name: 'Anthropic Mock', apiFormat: 'anthropic', baseUrl: `http://127.0.0.1:${port}/anthropic/v1`, apiKey: 'sk-ant-1' },
          ],
          profiles: [
            { id: 'prof-oai', name: 'GPT-4.1', providerId: 'prov-oai', model: 'gpt-4.1' },
            { id: 'prof-ant', name: 'Claude', providerId: 'prov-ant', model: 'claude-sonnet-4-20250514' },
          ],
          defaultRoute: { profileId: 'prof-oai', effort: 'default', fallbacks: [] },
          botRoutes: {},
          scenarioRoutes: {},
        }),
      });
      expect(putRes.status).toBe(200);

      const syncRes = await fetch(`${server.url}/admin/api/model/sync`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: 'prov-oai' }),
      });
      const syncJson = (await syncRes.json()) as { ok: boolean; modelIds: string[]; addedCount: number };
      expect(syncJson.ok).toBe(true);
      expect(syncJson.modelIds).toEqual(['gpt-4.1', 'o4-mini']);
      expect(syncJson.addedCount).toBe(2);

      // 3. Live turn routes to real provider immediately (including tool call + usage persistence)
      const statusRes = await fetch(`${server.url}/admin/api/status`);
      expect(((await statusRes.json()) as { demoLlm: boolean }).demoLlm).toBe(false);

      await client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: 'please calc 7*8' });
      await server.kernel.drainAgent('main');
      const tail = (await client.getAgentTranscriptTail({ id: 'main' })).entries;
      const reply = [...tail].reverse().find((e) => e.kind === 'send-message') as { message: { content: string } };
      expect(reply.message.content).toBe('OpenAI Chat result 56');

      const eventCount = (server.db.db.prepare("SELECT COUNT(*) AS c FROM token_usage_events WHERE model = 'gpt-4.1'").get() as { c: number }).c;
      expect(eventCount).toBeGreaterThanOrEqual(2);
    } finally {
      await new Promise<void>((r) => mock.close(() => r()));
    }
  });
});
