import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { stripAssistantEchoFromTranscript } from '../src/server/voice.js';

const servers: HostServer[] = [];
const httpServers: Array<{ close: () => Promise<void> }> = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(httpServers.splice(0).map((m) => m.close()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const VAD_FRAME_BYTES = 960; // 20ms @ 24kHz mono PCM16

function makePcmFrame(amplitude: number): Buffer {
  const buf = Buffer.alloc(VAD_FRAME_BYTES);
  for (let i = 0; i < VAD_FRAME_BYTES / 2; i++) {
    buf.writeInt16LE(i % 2 === 0 ? amplitude : -amplitude, i * 2);
  }
  return buf;
}

describe('voice echo guard (pre-roll ring buffer, playback.done drain, STT self-echo filter)', () => {
  it('strips leaked assistant echo prefixes and drops pure self-echo without harming real user speech', () => {
    // 1. Exact real-world Chinese numeral echo prefix + user follow-up
    expect(
      stripAssistantEchoFromTranscript(
        '现在是下午4点24分。 可是现在是凌晨。',
        '现在是下午四点二十四分。',
      ),
    ).toBe('可是现在是凌晨。');

    // 2. Fuzzy speaker echo prefix + user request
    expect(
      stripAssistantEchoFromTranscript(
        '我不太会唱歌，唱出来可能有点…… 那你给我唱几句《富士山下》吧。',
        '我不太会唱歌，唱出来可能跑调。不过你要是想听，我可以哼两句逗逗你。',
      ),
    ).toBe('那你给我唱几句《富士山下》吧。');

    // 3. Fuzzy misheard apology echo prefix + user correction
    expect(
      stripAssistantEchoFromTranscript(
        '道歉，是我听错了。 不，我姓韩。',
        '抱歉陆，是我听岔了。你刚才说自己姓陆，我就把陆字当成名字了。',
      ),
    ).toBe('不，我姓韩。');

    // 4. Pure self-echo (no real user speech) -> empty string (dropped silently)
    expect(
      stripAssistantEchoFromTranscript(
        '好的，那你有需要查天气或者做别的事的时候，记得发到文字聊天里。',
        '好的，陆。那你有需要查天气或者做别的事的时候，记得发到文字聊天里，我就能帮你处理了。',
      ),
    ).toBe('');

    // 5. Short acknowledgements must NEVER be falsely stripped
    expect(stripAssistantEchoFromTranscript('好的', '好的，没问题，我马上帮你查。')).toBe('好的');
    expect(stripAssistantEchoFromTranscript('不是的', '不是的，你可以换一个试试。')).toBe('不是的');
    expect(stripAssistantEchoFromTranscript('Okay', 'Okay, let me check that for you right now.')).toBe('Okay');

    // 6. Normal topical follow-up question must NEVER be stripped
    expect(
      stripAssistantEchoFromTranscript(
        '那明天海伦市会下雪吗？',
        '今天海伦市晴转多云，最低零下三十五度，最高零下二十三度。',
      ),
    ).toBe('那明天海伦市会下雪吗？');

    // 7. Long assistant echo prefix + strong terminator + short user barge-in must keep user barge-in
    expect(
      stripAssistantEchoFromTranscript(
        '今天北京天气晴转多云，白天最高气温二十度。停一下。',
        '今天北京天气晴转多云，白天最高气温二十度。',
      ),
    ).toBe('停一下。');

    // 8. Long assistant echo prefix + comma + short user barge-in must rescue the user clause
    expect(
      stripAssistantEchoFromTranscript(
        '今天北京天气晴转多云，白天最高气温二十度，停一下',
        '今天北京天气晴转多云，白天最高气温二十度。',
      ),
    ).toBe('停一下');

    // 9. Echo prefix with filler + comma + user barge-in request must rescue the user clause
    expect(
      stripAssistantEchoFromTranscript(
        '好的，那你有需要查天气或者做别的事的时候，换个话题吧',
        '好的，陆。那你有需要查天气或者做别的事的时候，记得发到文字聊天里。',
      ),
    ).toBe('换个话题吧');
  });

  it('bounds pre-onset audio via pre-roll ring buffer, clears buffered echo on response.playback.done, and drops pure self-echo STT', async () => {
    const sttAudioSizes: number[] = [];
    const sttResponses = [
      '现在几点了？',
      '现在是下午四点二十四分。', // Pure self-echo of assistant reply -> must be dropped silently!
      '现在是下午4点24分。 可是现在是凌晨。', // Echo prefix + real user speech -> prefix stripped!
    ];
    let sttIdx = 0;
    const mockServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(ch as Buffer);
      const rawBody = Buffer.concat(chunks);
      if (req.url === '/v1/audio/transcriptions' && req.method === 'POST') {
        sttAudioSizes.push(rawBody.length);
        const text = sttResponses[sttIdx++] ?? 'fallback';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text }));
        return;
      }
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const parsed = JSON.parse(rawBody.toString('utf8')) as { messages: Array<{ role: string; content: string }> };
        const lastUser = parsed.messages[parsed.messages.length - 1]?.content ?? '';
        const reply = lastUser.includes('凌晨')
          ? '抱歉，现在其实是凌晨四点二十四分。'
          : '现在是下午四点二十四分。';
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-echo-test',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-echo-test',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => mockServer.listen(0, '127.0.0.1', r));
    const port = (mockServer.address() as { port: number }).port;
    httpServers.push({ close: () => new Promise<void>((r) => mockServer.close(() => r())) });

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-voice-echo-'));
    tmpDirs.push(dataDir);
    fs.writeFileSync(
      path.join(dataDir, 'speech.json'),
      JSON.stringify({
        enabled: true,
        provider: 'openai',
        model: 'whisper-1',
        endpoint: `http://127.0.0.1:${port}/v1/audio/transcriptions`,
        apiKey: 'sk-test',
      }),
    );

    const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
    servers.push(server);
    server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'EchoTest' });
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test' }],
        profiles: [{ id: 'prof-mock', name: 'MockM', providerId: 'p-mock', model: 'mock-voice' }],
        defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
    await server.start(false);

    const sessRes = await fetch(`${server.url}/local/voice/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', audioProcessing: 'native-aec-v1' }),
    });
    expect(sessRes.status).toBe(200);
    const sess = (await sessRes.json()) as { websocketUrl: string; clientSecret: string };

    const speechFrameB64 = makePcmFrame(5000).toString('base64');
    const quietFrameB64 = Buffer.alloc(VAD_FRAME_BYTES, 0).toString('base64');
    const transcripts: string[] = [];
    const replies: string[] = [];

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
      let stage = 0;
      ws.on('error', reject);
      ws.on('message', async (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as { type: string; transcript?: string; item_id?: string };
        if (msg.type === 'conversation.item.input_audio_transcription.completed' && msg.transcript) {
          transcripts.push(msg.transcript);
        }
        if (msg.type === 'response.audio_transcript.done' && msg.transcript) {
          replies.push(msg.transcript);
        }

        if (msg.type === 'conversation.created' && stage === 0) {
          stage = 1;
          // Send 4 seconds (200 frames) of idle/quiet audio BEFORE speaking — pre-roll ring buffer must cap it!
          for (let i = 0; i < 200; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: quietFrameB64 }));
          }
          // Speak for 140ms (7 frames) + silence 1500ms (75 frames)
          for (let i = 0; i < 7; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: speechFrameB64 }));
          }
          for (let i = 0; i < 75; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: quietFrameB64 }));
          }
        } else if (msg.type === 'response.done' && stage === 1) {
          stage = 2;
          // Simulate speaker echo arriving during playback, then client sends response.playback.done!
          for (let i = 0; i < 15; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: speechFrameB64 }));
          }
          ws.send(JSON.stringify({ type: 'response.playback.done', item_id: 'out-1' }));
          // Frames sent right inside the 350ms post-playback cooldown must be dropped (not trigger speech_started)
          for (let i = 0; i < 7; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: speechFrameB64 }));
          }
          // Wait past the 350ms cooldown, then send pure self-echo (sttResponses[1]) + real turn with echo prefix (sttResponses[2])
          setTimeout(() => {
            ws.send(
              JSON.stringify({
                type: 'session.update',
                session: { turn_detection: { type: 'server_vad', silence_duration_ms: 200 } },
              }),
            );
            // Turn 2: pure self-echo -> should be silently ignored (no response.done!)
            for (let i = 0; i < 7; i++) {
              ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: speechFrameB64 }));
            }
            for (let i = 0; i < 12; i++) {
              ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: quietFrameB64 }));
            }
            // Turn 3: echo prefix + real user speech -> prefix stripped cleanly!
            setTimeout(() => {
              for (let i = 0; i < 7; i++) {
                ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: speechFrameB64 }));
              }
              for (let i = 0; i < 12; i++) {
                ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: quietFrameB64 }));
              }
            }, 250);
          }, 420);
        } else if (msg.type === 'response.done' && stage === 2) {
          ws.close(1000, 'done');
        }
      });
      ws.on('close', () => setTimeout(resolve, 40));
    });

    // Turn 1 WAV must NOT contain the 4 seconds (192KB) of idle pre-onset audio!
    expect(sttAudioSizes.length).toBeGreaterThanOrEqual(3);
    expect(sttAudioSizes[0]!).toBeLessThan(110_000);

    // Pure self-echo was dropped silently (never emitted in transcripts or replied to),
    // and Turn 3 had its echoed assistant prefix stripped cleanly!
    expect(transcripts).toEqual(['现在几点了？', '可是现在是凌晨。']);
    expect(replies).toEqual(['现在是下午四点二十四分。', '抱歉，现在其实是凌晨四点二十四分。']);
  });

  it('preserves barge-in PCM and transcribes ASR text despite stale response.playback.done, trailing silence, and prior auto-commit dedup', async () => {
    const sttAudioSizes: number[] = [];
    const sttResponses = ['今天天气怎么样？', '停一下'];
    let sttIdx = 0;
    const mockServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(ch as Buffer);
      const rawBody = Buffer.concat(chunks);
      if (req.url === '/v1/audio/transcriptions' && req.method === 'POST') {
        sttAudioSizes.push(rawBody.length);
        const text = sttResponses[sttIdx++] ?? 'fallback';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text }));
        return;
      }
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const parsed = JSON.parse(rawBody.toString('utf8')) as { messages: Array<{ role: string; content: string }> };
        const lastUser = parsed.messages[parsed.messages.length - 1]?.content ?? '';
        const reply = lastUser.includes('停一下')
          ? '好的，我先停下来。'
          : '今天北京天气晴转多云，白天最高气温二十度，晚上气温比较低。';
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-barge-asr',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-barge-asr',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => mockServer.listen(0, '127.0.0.1', r));
    const port = (mockServer.address() as { port: number }).port;
    httpServers.push({ close: () => new Promise<void>((r) => mockServer.close(() => r())) });

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-voice-barge-asr-'));
    tmpDirs.push(dataDir);
    fs.writeFileSync(
      path.join(dataDir, 'speech.json'),
      JSON.stringify({
        enabled: true,
        provider: 'openai',
        model: 'whisper-1',
        endpoint: `http://127.0.0.1:${port}/v1/audio/transcriptions`,
        apiKey: 'sk-test',
      }),
    );

    const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
    servers.push(server);
    server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'BargeAsrTest' });
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test' }],
        profiles: [{ id: 'prof-mock', name: 'MockM', providerId: 'p-mock', model: 'mock-voice' }],
        defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
    await server.start(false);

    const sessRes = await fetch(`${server.url}/local/voice/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', audioProcessing: 'native-aec-v1' }),
    });
    expect(sessRes.status).toBe(200);
    const sess = (await sessRes.json()) as { websocketUrl: string; clientSecret: string };

    const speechFrameB64 = makePcmFrame(5000).toString('base64');
    // Soft barge-in speech below Host speechThreshold (0.015) so Host inSpeech stays false,
    // plus long trailing silence (> 360ms preRollFrames window) before client commit.
    const softSpeechB64 = makePcmFrame(260).toString('base64');
    const quietFrameB64 = Buffer.alloc(VAD_FRAME_BYTES, 0).toString('base64');
    const transcripts: string[] = [];
    const replies: string[] = [];
    let firstOutItemId = '';

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
      let stage = 0;
      ws.on('error', reject);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as {
          type: string;
          transcript?: string;
          item_id?: string;
          item?: { id?: string };
        };
        if (msg.type === 'response.output_item.added' && msg.item?.id && !firstOutItemId) {
          firstOutItemId = msg.item.id;
        }
        if (msg.type === 'conversation.item.input_audio_transcription.completed' && msg.transcript) {
          transcripts.push(msg.transcript);
        }
        if (msg.type === 'response.audio_transcript.done' && msg.transcript) {
          replies.push(msg.transcript);
        }

        if (msg.type === 'conversation.created' && stage === 0) {
          stage = 1;
          ws.send(
            JSON.stringify({
              type: 'session.update',
              session: { turn_detection: { type: 'server_vad', silence_duration_ms: 200 } },
            }),
          );
          // Turn 1 via server VAD -> sets pendingAutoCommitDedup = true
          for (let i = 0; i < 7; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: speechFrameB64 }));
          }
          for (let i = 0; i < 12; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: quietFrameB64 }));
          }
        } else if (msg.type === 'response.done' && stage === 1) {
          stage = 2;
          // Active barge-in while pendingAutoCommitDedup is true:
          // client sends response.cancel + truncate, then soft barge-in speech,
          // then a stale response.playback.done arrives, then 1s of trailing silence, then commit.
          ws.send(JSON.stringify({ type: 'response.cancel' }));
          ws.send(
            JSON.stringify({
              type: 'conversation.item.truncate',
              item_id: firstOutItemId || 'out-stale-1',
              content_index: 0,
              audio_end_ms: 400,
            }),
          );
          for (let i = 0; i < 10; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: softSpeechB64 }));
          }
          // Stale playback.done arriving mid-barge-in MUST NOT wipe captured barge-in PCM!
          ws.send(JSON.stringify({ type: 'response.playback.done', item_id: firstOutItemId || 'out-stale-1' }));
          for (let i = 0; i < 50; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: quietFrameB64 }));
          }
          ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
        } else if (msg.type === 'response.done' && stage === 2) {
          ws.close(1000, 'done');
        }
      });
      ws.on('close', () => setTimeout(resolve, 40));
    });

    expect(sttAudioSizes).toHaveLength(2);
    expect(sttAudioSizes[1]!).toBeGreaterThan(0);
    // Trimmed trailing silence should keep Turn 2 compact (not full 1200ms = 57.6KB of silence)
    expect(sttAudioSizes[1]!).toBeLessThan(40_000);
    expect(transcripts).toEqual(['今天天气怎么样？', '停一下']);
    expect(replies).toEqual([
      '今天北京天气晴转多云，白天最高气温二十度，晚上气温比较低。',
      '好的，我先停下来。',
    ]);
  });
});
