import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { buildVoiceOrchestrationTools } from '../src/kernel/voice-tools.js';

const servers: HostServer[] = [];
const mockServers: Array<{ close: () => Promise<void> }> = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(mockServers.splice(0).map((m) => m.close()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface RecordedCall {
  model: string;
  messages: Array<{ role: string; content: unknown; tool_calls?: unknown[] }>;
  tools?: Array<{ function?: { name?: string } }>;
}

function writeSseReply(res: http.ServerResponse, reply: string) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  if (reply) {
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-voice',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }],
      })}\n\n`,
    );
  }
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-voice',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function writeSseTextAndToolCall(
  res: http.ServerResponse,
  text: string,
  toolCall: { id: string; name: string; arguments: Record<string, unknown> },
) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  if (text) {
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-vt',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
      })}\n\n`,
    );
  }
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-vt',
      object: 'chat.completion.chunk',
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: toolCall.id,
                type: 'function',
                function: {
                  name: toolCall.name,
                  arguments: JSON.stringify(toolCall.arguments),
                },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-vt',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function startMockOpenAi(
  handler: (body: RecordedCall, callIndex: number, res: http.ServerResponse) => void | Promise<void>,
) {
  return new Promise<{ url: string; calls: RecordedCall[]; close: () => Promise<void> }>((resolve) => {
    const calls: RecordedCall[] = [];
    const srv = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(ch as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RecordedCall;
        const idx = calls.length;
        calls.push(body);
        await handler(body, idx, res);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      const handle = {
        url: `http://127.0.0.1:${addr.port}/v1`,
        calls,
        close: () => new Promise<void>((r) => srv.close(() => r())),
      };
      mockServers.push(handle);
      resolve(handle);
    });
  });
}

function createServerWithVoiceMock(mockUrl: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-voice-end-'));
  tmpDirs.push(dir);
  const server = createHostServer({ dataDir: dir, port: 0, host: '127.0.0.1', forceDemoLlm: false });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'EndCallTest' });
  server.db.saveModelConfig(
    {
      version: 1,
      providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mockUrl, apiKey: 'sk-test' }],
      profiles: [{ id: 'prof-voice', name: 'VoiceFast', providerId: 'p-mock', model: 'voice-fast-chat' }],
      defaultRoute: { profileId: 'prof-voice', effort: 'default', fallbacks: [] },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: { voiceCall: { profileId: 'prof-voice', effort: 'default' } },
    },
    'ok',
    null,
  );
  return { server, admin, token };
}

describe('EndVoiceCall tool & graceful hangup', () => {
  it('buildVoiceOrchestrationTools exposes EndVoiceCall regardless of includeTransfer', () => {
    const withoutTransfer = buildVoiceOrchestrationTools({ includeTransfer: false }).map((t) => t.name);
    const withTransfer = buildVoiceOrchestrationTools({ includeTransfer: true }).map((t) => t.name);

    expect(withoutTransfer).toContain('EndVoiceCall');
    expect(withoutTransfer).not.toContain('TransferVoiceCall');
    expect(withTransfer).toContain('EndVoiceCall');
    expect(withTransfer).toContain('TransferVoiceCall');
  });

  it('streamVoiceTurn breaks after step 0 when speaking goodbye and calling EndVoiceCall', async () => {
    const mock = await startMockOpenAi((_body, _idx, res) => {
      writeSseTextAndToolCall(res, '好的，那先挂啦，拜拜！', {
        id: 'call_end_1',
        name: 'EndVoiceCall',
        arguments: { reason: 'caller_said_bye' },
      });
    });

    const { server, admin } = createServerWithVoiceMock(mock.url);
    const deltas: string[] = [];
    const res = await server.kernel.streamVoiceTurn('main', admin.id, '拜拜啦', (d) => deltas.push(d));

    expect(res.ok).toBe(true);
    expect(res.endVoiceCall).toBe(true);
    expect(res.endVoiceCallReason).toBe('caller_said_bye');
    expect(res.text).toBe('好的，那先挂啦，拜拜！');
    expect(deltas.join('')).toBe('好的，那先挂啦，拜拜！');
    expect(mock.calls).toHaveLength(1);
  });

  it('streamVoiceTurn strips markdown from farewell when step 0 is silent and skips step 1', async () => {
    const mock = await startMockOpenAi((_body, _idx, res) => {
      writeSseTextAndToolCall(res, '', {
        id: 'call_end_2',
        name: 'EndVoiceCall',
        arguments: { reason: 'wrapped_up', farewell: '**拜拜**，回聊！' },
      });
    });

    const { server, admin } = createServerWithVoiceMock(mock.url);
    const deltas: string[] = [];
    const res = await server.kernel.streamVoiceTurn('main', admin.id, '没别的事了', (d) => deltas.push(d));

    expect(res.ok).toBe(true);
    expect(res.endVoiceCall).toBe(true);
    expect(res.endVoiceCallReason).toBe('wrapped_up');
    expect(res.text).toBe('拜拜，回聊！');
    expect(deltas.join('')).toBe('拜拜，回聊！');
    expect(mock.calls).toHaveLength(1);
  });

  it('streamVoiceTurn disables tools on step 1 when EndVoiceCall had no speech or farewell and uses fallback if empty', async () => {
    const mock = await startMockOpenAi((_body, idx, res) => {
      if (idx === 0) {
        writeSseTextAndToolCall(res, '', {
          id: 'call_end_3',
          name: 'EndVoiceCall',
          arguments: { reason: 'done' },
        });
        return;
      }
      writeSseReply(res, '');
    });

    const { server, admin } = createServerWithVoiceMock(mock.url);
    const deltas: string[] = [];
    const res = await server.kernel.streamVoiceTurn('main', admin.id, '挂了吧', (d) => deltas.push(d));

    expect(res.ok).toBe(true);
    expect(res.endVoiceCall).toBe(true);
    expect(res.endVoiceCallReason).toBe('done');
    expect(mock.calls).toHaveLength(2);
    expect(mock.calls[1]?.tools ?? []).toHaveLength(0);
    expect(res.text).toBe('好的，那先挂啦，拜拜。');
    expect(deltas.join('')).toBe('好的，那先挂啦，拜拜。');
  });

  it('handles live WS EndVoiceCall flow: waits for response.playback.done, closes 1000, and persists agent-ended receipt', async () => {
    const mock = await startMockOpenAi((_body, _idx, res) => {
      writeSseTextAndToolCall(res, '拜拜！', {
        id: 'call_ws_end_1',
        name: 'EndVoiceCall',
        arguments: { reason: 'conversation_done' },
      });
    });

    const { server, token } = createServerWithVoiceMock(mock.url);
    await server.start(false);

    const sessRes = await fetch(`${server.url}/local/voice/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main' }),
    });
    expect(sessRes.status).toBe(200);
    const sess = (await sessRes.json()) as { callId: string; websocketUrl: string; clientSecret: string };

    const events: Array<Record<string, unknown>> = [];
    const closeInfo = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
      const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
      const timeout = setTimeout(() => {
        ws.terminate();
        reject(new Error('Timed out waiting for graceful WS close'));
      }, 6000);
      ws.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        events.push(msg);
        if (msg.type === 'session.created') {
          expect((msg.session as { capabilities?: { offerEndCall?: boolean } })?.capabilities?.offerEndCall).toBe(true);
          ws.send(
            JSON.stringify({
              type: 'conversation.item.create',
              item: { role: 'user', content: [{ type: 'input_text', text: '再见' }] },
            }),
          );
        } else if (msg.type === 'voice.ended') {
          expect(msg.endedBy).toBe('agent');
          expect(msg.waitForPlayback).toBe(true);
          expect(msg.reason).toBe('conversation_done');
          ws.send(
            JSON.stringify({
              type: 'response.playback.done',
              ...(typeof msg.item_id === 'string' ? { item_id: msg.item_id } : {}),
            }),
          );
        }
      });
      ws.on('close', (code, reasonBuf) => {
        clearTimeout(timeout);
        resolve({ code, reason: reasonBuf.toString('utf8') });
      });
    });

    const responseDoneIdx = events.findIndex((e) => e.type === 'response.done');
    const voiceEndedIdx = events.findIndex((e) => e.type === 'voice.ended');
    expect(responseDoneIdx).toBeGreaterThanOrEqual(0);
    expect(voiceEndedIdx).toBeGreaterThan(responseDoneIdx);
    expect(closeInfo.code).toBe(1000);

    // Wait briefly for DB close handler to flush receipt
    await new Promise((r) => setTimeout(r, 100));
    const tail = server.db.getTranscriptTail('main', undefined, 20).entries;
    const receipt = tail.find((e) => e.kind === 'voice-call') as Record<string, unknown> | undefined;
    expect(receipt).toBeTruthy();
    expect(receipt?.ending).toBe('agent-ended');
    const turns = Array.isArray(receipt?.turns) ? (receipt.turns as Array<{ speaker: string; text: string }>) : [];
    expect(turns.some((t) => t.speaker === 'user' && t.text === '再见')).toBe(true);
    expect(turns.some((t) => t.speaker === 'assistant' && t.text === '拜拜！')).toBe(true);
  });

  it('closes live WS with code 1000 via fallback timer when client never sends response.playback.done', async () => {
    const mock = await startMockOpenAi((_body, _idx, res) => {
      writeSseTextAndToolCall(res, '好', {
        id: 'call_ws_end_2',
        name: 'EndVoiceCall',
        arguments: { reason: 'timeout_check' },
      });
    });

    const { server, token } = createServerWithVoiceMock(mock.url);
    await server.start(false);

    const sessRes = await fetch(`${server.url}/local/voice/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main' }),
    });
    const sess = (await sessRes.json()) as { websocketUrl: string; clientSecret: string };

    let sawVoiceEnded = false;
    const closeCode = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
      const timeout = setTimeout(() => {
        ws.terminate();
        reject(new Error('Fallback close timer did not fire in time'));
      }, 6000);
      ws.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as { type?: string };
        if (msg.type === 'session.created') {
          ws.send(
            JSON.stringify({
              type: 'conversation.item.create',
              item: { role: 'user', content: [{ type: 'input_text', text: '挂吧' }] },
            }),
          );
        } else if (msg.type === 'voice.ended') {
          sawVoiceEnded = true;
          // Intentionally do NOT send response.playback.done
        }
      });
      ws.on('close', (code) => {
        clearTimeout(timeout);
        resolve(code);
      });
    });

    expect(sawVoiceEnded).toBe(true);
    expect(closeCode).toBe(1000);
  });

  it('tools.execute EndVoiceCall errors when idle, ends active call with farewell, and cancels ringing call', async () => {
    const mock = await startMockOpenAi((_body, _idx, res) => {
      writeSseReply(res, '你好');
    });
    const { server, admin, token } = createServerWithVoiceMock(mock.url);
    await server.start(false);

    // 1. No active call -> error
    const noCall = await server.kernel.tools.execute('main', admin.id, 'EndVoiceCall', { reason: 'done' });
    expect(noCall.isError).toBe(true);
    expect((noCall.output as { error: string }).error).toMatch(/No active voice call/i);

    // 2. Ringing proactive incoming call -> cancelled
    const inc = server.voice.initiateIncomingCall({
      agentId: 'main',
      userId: admin.id,
      reason: 'check in',
      ringTimeoutMs: 30_000,
    });
    expect(inc.ok).toBe(true);
    const cancelRes = await server.kernel.tools.execute('main', admin.id, 'EndVoiceCall', {
      reason: 'no_longer_needed',
    });
    expect(cancelRes.isError).toBeFalsy();
    expect((cancelRes.output as { ending: string }).ending).toBe('cancelled');
    expect(server.voice.getActiveIncomingCallForUser(admin.id)).toBeNull();

    // 3. Active WS call -> speaks farewell, emits voice.ended, closes 1000
    const sessRes = await fetch(`${server.url}/local/voice/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main' }),
    });
    const sess = (await sessRes.json()) as { websocketUrl: string; clientSecret: string };

    const seenEvents: Array<Record<string, unknown>> = [];
    const closeCode = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
      const timeout = setTimeout(() => {
        ws.terminate();
        reject(new Error('Active WS call did not close after EndVoiceCall tool execution'));
      }, 6000);
      ws.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        seenEvents.push(msg);
        if (msg.type === 'session.created') {
          void server.kernel.tools
            .execute('main', admin.id, 'EndVoiceCall', {
              reason: 'manual_tool_end',
              farewell: '先挂啦！',
            })
            .then((out) => {
              expect(out.isError).toBeFalsy();
              expect((out.output as { ending: string }).ending).toBe('agent-ended');
            })
            .catch(reject);
        } else if (msg.type === 'voice.ended') {
          ws.send(
            JSON.stringify({
              type: 'response.playback.done',
              ...(typeof msg.item_id === 'string' ? { item_id: msg.item_id } : {}),
            }),
          );
        }
      });
      ws.on('close', (code) => {
        clearTimeout(timeout);
        resolve(code);
      });
    });

    expect(closeCode).toBe(1000);
    expect(seenEvents.some((e) => e.type === 'response.audio_transcript.done' && e.transcript === '先挂啦！')).toBe(true);
    const endedEv = seenEvents.find((e) => e.type === 'voice.ended' && e.endedBy === 'agent');
    expect(endedEv).toBeTruthy();
    expect(typeof endedEv?.estimatedAudioMs).toBe('number');
    expect(Number(endedEv?.estimatedAudioMs ?? 0)).toBeGreaterThan(0);
  });

  it('tools.execute EndVoiceCall without farewell waits for still-playing assistant response before closing WS', async () => {
    const mock = await startMockOpenAi((_body, _idx, res) => {
      writeSseReply(res, '这是一段稍微长一点的语音回复，确认一下你会等我全部说完再挂断电话。');
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-voice-end-drain-'));
    tmpDirs.push(dir);
    const fakeMp3 = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x03]), Buffer.alloc(12_000, 0x33)]);
    fs.writeFileSync(
      path.join(dir, 'voice.json'),
      JSON.stringify({
        enabled: true,
        tts: {
          enabled: true,
          provider: 'openai',
          endpoint: 'https://tts.example.test/v1/audio/speech',
          apiKey: 'sk-test',
        },
      }),
    );
    const server = createHostServer({
      dataDir: dir,
      port: 0,
      host: '127.0.0.1',
      forceDemoLlm: false,
      fetchImpl: async (url, init) => {
        if (String(url).includes('tts.example.test')) {
          return new Response(fakeMp3, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
        }
        return fetch(url as Parameters<typeof fetch>[0], init as Parameters<typeof fetch>[1]);
      },
    });
    servers.push(server);
    const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'EndDrainTest' });
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-test' }],
        profiles: [{ id: 'prof-voice', name: 'VoiceFast', providerId: 'p-mock', model: 'voice-fast-chat' }],
        defaultRoute: { profileId: 'prof-voice', effort: 'default', fallbacks: [] },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: { voiceCall: { profileId: 'prof-voice', effort: 'default' } },
      },
      'ok',
      null,
    );
    await server.start(false);

    const sessRes = await fetch(`${server.url}/local/voice/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main' }),
    });
    const sess = (await sessRes.json()) as { websocketUrl: string; clientSecret: string };

    let voiceEndedMsg: Record<string, unknown> | undefined;
    const closeCode = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
      const timeout = setTimeout(() => {
        ws.terminate();
        reject(new Error('Timed out waiting for deferred hangup'));
      }, 6000);
      ws.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.type === 'session.created') {
          ws.send(
            JSON.stringify({
              type: 'conversation.item.create',
              item: { role: 'user', content: [{ type: 'input_text', text: '说说看' }] },
            }),
          );
        } else if (msg.type === 'response.done') {
          // Request hangup WITHOUT farewell while audio from response.done is still playbackPending
          void server.kernel.tools
            .execute('main', admin.id, 'EndVoiceCall', { reason: 'after_speech' })
            .then((out) => {
              expect(out.isError).toBeFalsy();
            })
            .catch(reject);
        } else if (msg.type === 'voice.ended') {
          voiceEndedMsg = msg;
          ws.send(
            JSON.stringify({
              type: 'response.playback.done',
              ...(typeof msg.item_id === 'string' ? { item_id: msg.item_id } : {}),
            }),
          );
        }
      });
      ws.on('close', (code) => {
        clearTimeout(timeout);
        resolve(code);
      });
    });

    expect(closeCode).toBe(1000);
    expect(voiceEndedMsg?.waitForPlayback).toBe(true);
    expect(typeof voiceEndedMsg?.item_id).toBe('string');
    expect(Number(voiceEndedMsg?.estimatedAudioMs ?? 0)).toBeGreaterThan(0);
  });
});
