import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createHostServer, type HostServer } from '../src/server/app.js';
import {
  DEFAULT_VAD_ONSET_MS,
  DEFAULT_VAD_SILENCE_MS,
  DEFAULT_VAD_SILENCE_THRESHOLD,
  DEFAULT_VAD_SPEECH_THRESHOLD,
  VAD_FRAME_BYTES,
  computePcm16Rms,
  extractSpeakableSegments,
  resolveVadConfigUpdate,
  stripMarkdownForSpeech,
} from '../src/server/voice.js';
import {
  encodeX11UnicodeKeysym,
  injectVncEmbedBridge,
  requiresClipboardFallback,
} from '../src/server/vnc.js';

function makePcmFrame(amplitudeInt16: number, bytes = VAD_FRAME_BYTES): Buffer {
  const buf = Buffer.alloc(bytes);
  const samples = Math.floor(bytes / 2);
  for (let i = 0; i < samples; i++) {
    // Alternating-ish / constant square or signed wave; use sine for realistic audio
    const val = Math.round(amplitudeInt16 * Math.sin((2 * Math.PI * 440 * i) / 24000));
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, val)), i * 2);
  }
  return buf;
}

describe('Phase C: Voice Server-Side Silence VAD', () => {
  let tmpDir: string;
  let server: HostServer;
  let token: string;
  const origTtsUrl = process.env.ROKBOT_TTS_URL;

  const call = async (method: string, body: unknown = {}) => {
    const r = await fetch(`${server.url}/api/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: (await r.json().catch(() => null)) as any };
  };

  const createVoiceSession = async (agentId: string) => {
    const r = await fetch(`${server.url}/local/voice/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ agentId, audioProcessing: 'native-aec-v1' }),
    });
    expect(r.status).toBe(200);
    return (await r.json()) as { callId: string; clientSecret: string; websocketUrl: string };
  };

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-phasec-voice-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    await server.start(false);
    token = server.auth.login(
      { deviceName: 'Mac', platform: 'desktop', clientDeviceId: 'pc-vad-1', username: 'admin', password: 'password123' },
      server.url,
    ).token;
  });

  afterEach(async () => {
    if (origTtsUrl === undefined) delete process.env.ROKBOT_TTS_URL;
    else process.env.ROKBOT_TTS_URL = origTtsUrl;
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('computes PCM16 RMS and parses session.update turn_detection options cleanly', () => {
    const quiet = Buffer.alloc(VAD_FRAME_BYTES, 0);
    expect(computePcm16Rms(quiet)).toBe(0);

    const speech = makePcmFrame(4000);
    const rms = computePcm16Rms(speech);
    expect(rms).toBeGreaterThan(DEFAULT_VAD_SPEECH_THRESHOLD);
    expect(rms).toBeLessThan(0.2);

    expect(DEFAULT_VAD_SILENCE_MS).toBe(1500);
    expect(DEFAULT_VAD_SILENCE_THRESHOLD).toBe(0.01);

    const defaults = resolveVadConfigUpdate({});
    expect(defaults).toEqual({
      vadEnabled: true,
      speechThreshold: DEFAULT_VAD_SPEECH_THRESHOLD,
      silenceThreshold: DEFAULT_VAD_SILENCE_THRESHOLD,
      onsetMs: DEFAULT_VAD_ONSET_MS,
      silenceMs: DEFAULT_VAD_SILENCE_MS,
    });

    const updated = resolveVadConfigUpdate({
      turn_detection: { type: 'server_vad', threshold: 0.04, silence_duration_ms: 450, onset_ms: 140 },
    });
    expect(updated).toEqual({
      vadEnabled: true,
      speechThreshold: 0.04,
      silenceThreshold: DEFAULT_VAD_SILENCE_THRESHOLD,
      onsetMs: 140,
      silenceMs: 450,
    });

    const explicitSilenceThreshold = resolveVadConfigUpdate({
      turn_detection: { type: 'server_vad', speech_threshold: 0.05, silence_threshold: 0.02 },
    });
    expect(explicitSilenceThreshold.speechThreshold).toBe(0.05);
    expect(explicitSilenceThreshold.silenceThreshold).toBe(0.02);

    const clampedSilenceThreshold = resolveVadConfigUpdate({ speechThreshold: 0.012 });
    expect(clampedSilenceThreshold.silenceThreshold).toBeCloseTo(0.0078, 6);

    const disabled = resolveVadConfigUpdate({ turn_detection: null }, updated);
    expect(disabled.vadEnabled).toBe(false);

    const disabledFlag = resolveVadConfigUpdate({ vadEnabled: false }, defaults);
    expect(disabledFlag.vadEnabled).toBe(false);
  });

  it('detects speech onset (>=120ms), auto-commits after default silenceMs (1500ms), and deduplicates explicit commit for same turn', async () => {
    const bot = (await call('createAgent', { name: 'VadAutoBot' })).body.agent;
    const sess = await createVoiceSession(bot.id);

    const speechFrameB64 = makePcmFrame(5000).toString('base64');
    const quietFrameB64 = Buffer.alloc(VAD_FRAME_BYTES, 0).toString('base64');
    const events: Array<{ type: string; [k: string]: unknown }> = [];

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
      let phase = 0;
      ws.on('error', reject);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as { type: string; [k: string]: unknown };
        events.push(msg);

        if (msg.type === 'conversation.created' && phase === 0) {
          phase = 1;
          // Sub-threshold brief impulse (80ms < 120ms) followed by silence must NOT trigger speech_started
          for (let i = 0; i < 4; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: speechFrameB64 }));
          }
          for (let i = 0; i < 6; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: quietFrameB64 }));
          }
          // Now send sustained speech >= 120ms (7 frames = 140ms) -> triggers speech_started
          for (let i = 0; i < 7; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: speechFrameB64 }));
          }
          // Followed by 75 quiet frames (1500ms) -> triggers speech_stopped + auto-commit
          for (let i = 0; i < 75; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: quietFrameB64 }));
          }
        } else if (msg.type === 'response.done' && phase === 1) {
          phase = 2;
          // Trailing explicit commit for the SAME turn must be deduplicated (not create a 2nd turn)
          ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
          // Verify turn 2 works after subsequent sustained speech + silence (with custom 200ms silence via session.update)
          ws.send(
            JSON.stringify({
              type: 'session.update',
              session: { turn_detection: { type: 'server_vad', silence_duration_ms: 200 } },
            }),
          );
          for (let i = 0; i < 7; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: speechFrameB64 }));
          }
          for (let i = 0; i < 10; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: quietFrameB64 }));
          }
        } else if (msg.type === 'response.done' && phase === 2) {
          ws.close(1000, 'done');
        }
      });
      ws.on('close', () => setTimeout(resolve, 40));
    });

    const startedEvents = events.filter((e) => e.type === 'input_audio_buffer.speech_started');
    const stoppedEvents = events.filter((e) => e.type === 'input_audio_buffer.speech_stopped');
    const doneEvents = events.filter((e) => e.type === 'response.done');
    expect(startedEvents).toHaveLength(2);
    expect(stoppedEvents).toHaveLength(2);
    expect(doneEvents).toHaveLength(2);
    // First speech onset started at 200ms (after the 4 speech + 6 quiet = 10 frames = 200ms)
    expect(startedEvents[0]!.audio_start_ms).toBe(200);
    // First turn stopped at 200ms + 140ms + 1500ms = 1840ms
    expect(stoppedEvents[0]!.audio_end_ms).toBe(1840);

    // Strictly 2 user turns + 2 assistant turns inside voice-call receipt without leaking chat messages
    const tail = server.db.getTranscriptTail(bot.id, undefined, 50).entries;
    const userMsgs = tail.filter((e) => e.kind === 'message' && (e as any).role === 'user');
    const botMsgs = tail.filter((e) => e.kind === 'send-message');
    expect(userMsgs).toHaveLength(0);
    expect(botMsgs).toHaveLength(0);
    const receipts = tail.filter((e) => e.kind === 'voice-call') as any[];
    expect(receipts).toHaveLength(1);
    expect(receipts[0].turns).toHaveLength(4);
    expect(receipts[0].turns.filter((t: any) => t.speaker === 'user')).toHaveLength(2);
    expect(receipts[0].turns.filter((t: any) => t.speaker === 'assistant')).toHaveLength(2);
  });

  it('keeps speech alive in the hysteresis band (0.012 RMS) without premature auto-commit', async () => {
    const bot = (await call('createAgent', { name: 'HysteresisBot' })).body.agent;
    const sess = await createVoiceSession(bot.id);

    const speechFrameB64 = makePcmFrame(5000).toString('base64');
    // 556 amplitude -> ~0.012 RMS, inside [silenceThreshold=0.010, speechThreshold=0.015)
    const softFrameB64 = makePcmFrame(556).toString('base64');
    const quietFrameB64 = Buffer.alloc(VAD_FRAME_BYTES, 0).toString('base64');
    const events: Array<{ type: string; [k: string]: unknown }> = [];

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
      let phase = 0;
      ws.on('error', reject);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as { type: string; [k: string]: unknown };
        events.push(msg);
        if (msg.type === 'conversation.created' && phase === 0) {
          phase = 1;
          for (let i = 0; i < 7; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: speechFrameB64 }));
          }
          // 100 soft frames = 2000ms inside hysteresis band: must NOT accumulate silence
          for (let i = 0; i < 100; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: softFrameB64 }));
          }
          // Followed by 75 true silence frames (1500ms) -> auto-commit
          for (let i = 0; i < 75; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: quietFrameB64 }));
          }
        } else if (msg.type === 'response.done' && phase === 1) {
          ws.close(1000, 'done');
        }
      });
      ws.on('close', () => setTimeout(resolve, 40));
    });

    const stoppedEvents = events.filter((e) => e.type === 'input_audio_buffer.speech_stopped');
    expect(stoppedEvents).toHaveLength(1);
    // 140ms speech + 2000ms hysteresis band + 1500ms silence = 3640ms
    expect(stoppedEvents[0]!.audio_end_ms).toBe(3640);
  });

  it('supports 2400ms long pacing via dynamic session.update', async () => {
    const bot = (await call('createAgent', { name: 'LongPacingBot' })).body.agent;
    const sess = await createVoiceSession(bot.id);

    const speechFrameB64 = makePcmFrame(5000).toString('base64');
    const quietFrameB64 = Buffer.alloc(VAD_FRAME_BYTES, 0).toString('base64');
    const events: Array<{ type: string; [k: string]: unknown }> = [];

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
      let phase = 0;
      ws.on('error', reject);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as { type: string; [k: string]: unknown };
        events.push(msg);
        if (msg.type === 'conversation.created' && phase === 0) {
          phase = 1;
          ws.send(
            JSON.stringify({
              type: 'session.update',
              session: { turn_detection: { type: 'server_vad', silence_duration_ms: 2400 } },
            }),
          );
          for (let i = 0; i < 7; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: speechFrameB64 }));
          }
          // 119 quiet frames = 2380ms (< 2400ms): must not commit yet
          for (let i = 0; i < 119; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: quietFrameB64 }));
          }
          // 1 more frame reaches 2400ms -> auto-commit
          ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: quietFrameB64 }));
        } else if (msg.type === 'response.done' && phase === 1) {
          ws.close(1000, 'done');
        }
      });
      ws.on('close', () => setTimeout(resolve, 40));
    });

    const updatedEvents = events.filter((e) => e.type === 'session.updated') as Array<{
      [k: string]: unknown;
    }>;
    const updatedSession = updatedEvents[0]?.session as { turn_detection?: { silence_duration_ms?: number } } | undefined;
    expect(updatedSession?.turn_detection?.silence_duration_ms).toBe(2400);

    const stoppedEvents = events.filter((e) => e.type === 'input_audio_buffer.speech_stopped');
    expect(stoppedEvents).toHaveLength(1);
    // 140ms speech + 2400ms silence = 2540ms
    expect(stoppedEvents[0]!.audio_end_ms).toBe(2540);
  });

  it('resets accumulated silence when shortening silence_duration_ms and keeps it on same-level rewrites', async () => {
    const bot = (await call('createAgent', { name: 'PacingShortenBot' })).body.agent;
    const sess = await createVoiceSession(bot.id);

    const speechFrameB64 = makePcmFrame(5000).toString('base64');
    const quietFrameB64 = Buffer.alloc(VAD_FRAME_BYTES, 0).toString('base64');
    const events: Array<{ type: string; [k: string]: unknown }> = [];

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
      let phase = 0;
      ws.on('error', reject);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as { type: string; [k: string]: unknown };
        events.push(msg);
        if (msg.type === 'conversation.created' && phase === 0) {
          phase = 1;
          ws.send(
            JSON.stringify({
              type: 'session.update',
              session: { turn_detection: { type: 'server_vad', silence_duration_ms: 2400 } },
            }),
          );
          for (let i = 0; i < 7; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: speechFrameB64 }));
          }
          // 50 quiet frames = 1000ms accumulated under the 2400ms pacing (not enough to commit)
          for (let i = 0; i < 50; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: quietFrameB64 }));
          }
          // Shorten to 900ms: previously accumulated silence must be discarded
          ws.send(
            JSON.stringify({
              type: 'session.update',
              session: { turn_detection: { type: 'server_vad', silence_duration_ms: 900 } },
            }),
          );
          // 1 quiet frame right after the switch must NOT commit
          ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: quietFrameB64 }));
          // 24 more quiet frames = 500ms total since switch
          for (let i = 0; i < 24; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: quietFrameB64 }));
          }
          // Same-level rewrite (voice/speed only, same silenceMs) must NOT reset accumulated silence
          ws.send(
            JSON.stringify({
              type: 'session.update',
              session: { speed: 1.1, turn_detection: { type: 'server_vad', silence_duration_ms: 900 } },
            }),
          );
          // 19 quiet frames = 880ms since switch: still below 900ms, must not commit
          for (let i = 0; i < 19; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: quietFrameB64 }));
          }
          // Final quiet frame reaches 900ms since switch -> auto-commit
          ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: quietFrameB64 }));
        } else if (msg.type === 'response.done' && phase === 1) {
          ws.close(1000, 'done');
        }
      });
      ws.on('close', () => setTimeout(resolve, 40));
    });

    const stoppedEvents = events.filter((e) => e.type === 'input_audio_buffer.speech_stopped');
    expect(stoppedEvents).toHaveLength(1);
    // 140ms speech + 1000ms pre-switch silence + 900ms post-switch silence = 2040ms
    expect(stoppedEvents[0]!.audio_end_ms).toBe(2040);
  });

  it('manual mode (turn_detection: null) never auto-commits and only commits on explicit input_audio_buffer.commit', async () => {
    const bot = (await call('createAgent', { name: 'ManualPacingBot' })).body.agent;
    const sess = await createVoiceSession(bot.id);

    const speechFrameB64 = makePcmFrame(5000).toString('base64');
    const quietFrameB64 = Buffer.alloc(VAD_FRAME_BYTES, 0).toString('base64');
    const events: Array<{ type: string; [k: string]: unknown }> = [];

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
      let phase = 0;
      ws.on('error', reject);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as { type: string; [k: string]: unknown };
        events.push(msg);
        if (msg.type === 'conversation.created' && phase === 0) {
          phase = 1;
          ws.send(JSON.stringify({ type: 'session.update', session: { turn_detection: null } }));
          for (let i = 0; i < 7; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: speechFrameB64 }));
          }
          // 250 quiet frames = 5000ms of silence: manual mode must not auto-commit
          for (let i = 0; i < 250; i++) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: quietFrameB64 }));
          }
          ws.send(
            JSON.stringify({
              type: 'input_audio_buffer.commit',
              item_id: 'manual-item-1',
              text: 'Manual mode explicit commit',
            }),
          );
        } else if (msg.type === 'response.done' && phase === 1) {
          phase = 2;
          ws.close(1000, 'done');
        }
      });
      ws.on('close', () => setTimeout(resolve, 40));
    });

    const updatedEvents = events.filter((e) => e.type === 'session.updated') as Array<{
      [k: string]: unknown;
    }>;
    const updatedSession = updatedEvents[0]?.session as { turn_detection?: unknown } | undefined;
    expect(updatedSession?.turn_detection).toBeNull();
    expect(events.filter((e) => e.type === 'input_audio_buffer.speech_started')).toHaveLength(0);
    const stoppedEvents = events.filter((e) => e.type === 'input_audio_buffer.speech_stopped');
    expect(stoppedEvents).toHaveLength(1);
    expect(stoppedEvents[0]!.item_id).toBe('manual-item-1');
    expect(events.filter((e) => e.type === 'response.done')).toHaveLength(1);
  });

  it('cancels in-flight TTS response on barge-in and supports vadEnabled=false with explicit commit/cancel/truncate', async () => {
    let ttsAbortedCount = 0;
    let releaseFirstTts: (() => void) | null = null;
    const mockTtsServer = http.createServer((req, res) => {
      if (req.url === '/v1/audio/speech' && req.method === 'POST') {
        req.on('close', () => {
          if (!res.writableEnded) ttsAbortedCount += 1;
        });
        if (!releaseFirstTts) {
          // Hold first TTS request open until barge-in aborts it (or timeout failsafe)
          releaseFirstTts = () => {
            if (!res.writableEnded) {
              res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
              res.end(Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]));
            }
          };
          return;
        }
        res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
        res.end(Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => mockTtsServer.listen(0, '127.0.0.1', r));
    const ttsPort = (mockTtsServer.address() as { port: number }).port;
    process.env.ROKBOT_TTS_URL = `http://127.0.0.1:${ttsPort}/v1/audio/speech`;

    try {
      const bot = (await call('createAgent', { name: 'BargeInBot' })).body.agent;
      const sess = await createVoiceSession(bot.id);
      const speechFrameB64 = makePcmFrame(5000).toString('base64');
      const quietFrameB64 = Buffer.alloc(VAD_FRAME_BYTES, 0).toString('base64');
      const events: Array<{ type: string; [k: string]: unknown }> = [];

      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
        let stage = 0;
        ws.on('error', reject);
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8')) as { type: string; [k: string]: unknown };
          events.push(msg);

          if (msg.type === 'conversation.created' && stage === 0) {
            stage = 1;
            ws.send(JSON.stringify({ type: 'input_audio_buffer.commit', text: 'First question' }));
          } else if (msg.type === 'response.audio_transcript.delta' && stage === 1) {
            stage = 2;
            // While first TTS is in-flight, user speaks >= 120ms -> barge-in cancels first TTS!
            for (let i = 0; i < 7; i++) {
              ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: speechFrameB64 }));
            }
          } else if (msg.type === 'response.cancelled' && stage === 2) {
            stage = 3;
            // Now disable VAD via session.update, send audio + silence (must NOT auto-commit), then explicit commit + truncate
            ws.send(JSON.stringify({ type: 'session.update', session: { vadEnabled: false } }));
            for (let i = 0; i < 50; i++) {
              ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: quietFrameB64 }));
            }
            ws.send(JSON.stringify({ type: 'conversation.item.truncate', item_id: 'out-prev', content_index: 0, audio_end_ms: 250 }));
            ws.send(JSON.stringify({ type: 'input_audio_buffer.commit', text: 'Manual commit after VAD off' }));
          } else if (msg.type === 'response.done' && stage === 3) {
            ws.close(1000, 'done');
          }
        });
        ws.on('close', () => setTimeout(resolve, 40));
      });

      const types = events.map((e) => e.type);
      expect(types).toContain('response.cancelled');
      expect(types).toContain('input_audio_buffer.speech_started');
      expect(types).toContain('conversation.item.truncated');
      // Only 1 response.done (the second turn; first turn was cancelled before completion)
      expect(events.filter((e) => e.type === 'response.done')).toHaveLength(1);
      expect(ttsAbortedCount).toBeGreaterThanOrEqual(1);
    } finally {
      releaseFirstTts?.();
      await new Promise<void>((r) => mockTtsServer.close(() => r()));
    }
  });

  it('chunks first segment smoothly and keeps follow-up short sentences batched before emitting ordered audio chunks', async () => {
    expect(stripMarkdownForSpeech('## Hello **world**! See [docs](https://example.com) https://raw.url')).toBe(
      'Hello world! See docs',
    );
    const first = extractSpeakableSegments('你好，我现在开始为你处理，请稍等。第二句来了。第三', true);
    expect(first.ready).toEqual(['你好，我现在开始为你处理，请稍等。']);
    expect(first.rest).toBe('第二句来了。第三');

    const ttsCalls: string[] = [];
    const mockTtsServer = http.createServer((req, res) => {
      if (req.url === '/v1/audio/speech' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (d) => chunks.push(d));
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { input?: string };
          ttsCalls.push(parsed.input ?? '');
          const idx = ttsCalls.length;
          res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
          res.end(Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, idx]));
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => mockTtsServer.listen(0, '127.0.0.1', r));
    const ttsPort = (mockTtsServer.address() as { port: number }).port;
    process.env.ROKBOT_TTS_URL = `http://127.0.0.1:${ttsPort}/v1/audio/speech`;

    try {
      const bot = (await call('createAgent', { name: 'StreamVoiceBot' })).body.agent;
      const sess = await createVoiceSession(bot.id);
      const events: Array<{ type: string; [k: string]: unknown }> = [];

      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
        ws.on('error', reject);
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8')) as { type: string; [k: string]: unknown };
          events.push(msg);
          if (msg.type === 'conversation.created') {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.commit', text: '帮我总结一下今天的工作进度' }));
          } else if (msg.type === 'response.done') {
            ws.close(1000, 'done');
          }
        });
        ws.on('close', () => setTimeout(resolve, 40));
      });

      const mp3Events = events.filter((e) => e.type === 'response.audio.mp3');
      const doneIdx = events.findIndex((e) => e.type === 'response.done');
      const firstMp3Idx = events.findIndex((e) => e.type === 'response.audio.mp3');
      expect(mp3Events.length).toBeGreaterThanOrEqual(2);
      expect(mp3Events.map((e) => e.chunk_index)).toEqual(mp3Events.map((_, idx) => idx));
      expect(firstMp3Idx).toBeGreaterThan(-1);
      expect(firstMp3Idx).toBeLessThan(doneIdx);
      expect(ttsCalls.length).toBeGreaterThanOrEqual(2);
    } finally {
      await new Promise<void>((r) => mockTtsServer.close(() => r()));
    }
  });

  it('resolves generic voice aliases to configured custom TTS voice and caps prefetch=1 concurrency at 2', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const seenVoices: string[] = [];
    const mockTtsServer = http.createServer((req, res) => {
      if (req.url === '/v1/audio/speech' && req.method === 'POST') {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          setTimeout(() => {
            inFlight -= 1;
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { voice?: string };
            seenVoices.push(String(parsed.voice ?? ''));
            res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
            res.end(Buffer.from([0x49, 0x44, 0x33, 0x03, 0, 0, 0, 0, 0, 0, 0xff, 0xfb, 0x90, 0x64]));
          }, 20);
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => mockTtsServer.listen(0, '127.0.0.1', r));
    const addr = mockTtsServer.address() as { port: number };
    fs.writeFileSync(
      path.join(tmpDir, 'voice.json'),
      JSON.stringify({
        version: 1,
        enabled: true,
        tts: {
          provider: 'openai',
          endpoint: `http://127.0.0.1:${addr.port}/v1/audio/speech`,
          apiKey: 'test-key',
          model: 'fish-audio/s3-pro:free',
          voice: '7f92f8afb8ec43bf81429cc1c9199cb1',
        },
      }),
    );

    try {
      const bot = (await call('createAgent', { name: 'VoiceAliasBot' })).body.agent;
      const sess = await createVoiceSession(bot.id);
      const events: Array<{ type: string; [k: string]: unknown }> = [];

      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
        ws.on('error', reject);
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8')) as { type: string; [k: string]: unknown };
          events.push(msg);
          if (msg.type === 'conversation.created') {
            ws.send(JSON.stringify({ type: 'session.update', session: { voice: 'alloy' } }));
            ws.send(JSON.stringify({ type: 'input_audio_buffer.commit', text: '帮我总结一下今天的工作进度' }));
          } else if (msg.type === 'response.done') {
            ws.close(1000, 'done');
          }
        });
        ws.on('close', () => setTimeout(resolve, 40));
      });

      expect(seenVoices.length).toBeGreaterThanOrEqual(2);
      expect(seenVoices.every((v) => v === '7f92f8afb8ec43bf81429cc1c9199cb1')).toBe(true);
      expect(maxInFlight).toBeGreaterThanOrEqual(1);
      expect(maxInFlight).toBeLessThanOrEqual(2);
    } finally {
      await new Promise<void>((r) => mockTtsServer.close(() => r()));
    }
  });
});

describe('Phase C: Cloud Computer VNC Bridge Upgrades', () => {
  function extractBridgeScript(): string {
    const html = injectVncEmbedBridge('<html><head></head><body><div id="noVNC_container"></div></body></html>');
    const m = /<script id="rokbot-vnc-embed-bridge">([\s\S]*?)<\/script>/.exec(html);
    expect(m).toBeTruthy();
    return m![1]!;
  }

  function createBridgeSandbox(options: { query?: string; initialConnected?: boolean } = {}) {
    const dispatchedCanvasEvents: Array<{ type: string; [k: string]: unknown }> = [];
    const dispatchedClipboardEvents: string[] = [];
    const postedParent: unknown[] = [];
    const androidEvents: string[] = [];
    const androidHaptics: string[] = [];
    const androidStates: string[] = [];
    const iosMessages: unknown[] = [];
    const createdElements: Array<Record<string, unknown>> = [];
    const elements = new Map<string, Record<string, unknown>>();
    const classSet = new Set<string>(options.initialConnected === false ? [] : ['noVNC_connected']);
    const attrs = new Map<string, string>();
    const docListeners: Record<string, Array<(e: Record<string, unknown>) => void>> = {};
    const mutationCallbacks: Array<() => void> = [];
    const rafQueue: Array<(ts: number) => void> = [];
    let rafSeq = 0;
    const cancelledRafs: number[] = [];

    const stageEl: Record<string, unknown> = {
      id: 'noVNC_container',
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 700 }),
      contains: (t: unknown) => t === canvasEl,
    };

    const canvasEl: Record<string, unknown> = {
      id: 'canvas',
      width: 1280,
      height: 800,
      style: { width: '', height: '', transform: '', transformOrigin: '' },
      parentElement: stageEl,
      toDataURL: () => 'data:image/png;base64,HOLD_FRAME_PNG',
      focus: () => {},
      dispatchEvent: (evt: Record<string, unknown>) => {
        dispatchedCanvasEvents.push(evt);
        return true;
      },
    };
    elements.set('noVNC_container', stageEl);

    const makeEl = (id: string, extra: Record<string, unknown> = {}) => {
      const el: Record<string, unknown> = {
        id,
        value: '',
        checked: false,
        clicked: 0,
        disabled: false,
        style: {},
        click() {
          this.clicked = Number(this.clicked) + 1;
        },
        addEventListener: () => {},
        dispatchEvent: (evt: { type: string }) => {
          if (id === 'noVNC_clipboard_text') dispatchedClipboardEvents.push(evt.type);
          return true;
        },
        ...extra,
      };
      elements.set(id, el);
      return el;
    };

    const voEl = makeEl('noVNC_setting_view_only', { checked: false });
    const rsEl = makeEl('noVNC_setting_resize', { value: 'scale' });
    const cbEl = makeEl('noVNC_clipboard_text', { value: '' });
    const connectBtnEl = makeEl('noVNC_connect_button');

    const bodyChildren: Array<Record<string, unknown>> = [];
    const makeDomNode = (tag: string) => {
      const node: Record<string, unknown> = {
        tagName: tag.toUpperCase(),
        id: '',
        className: '',
        innerHTML: '',
        src: '',
        alt: '',
        style: {},
        children: [] as Array<Record<string, unknown>>,
        parentNode: null as Record<string, unknown> | null,
        appendChild(child: Record<string, unknown>) {
          (this.children as Array<Record<string, unknown>>).push(child);
          child.parentNode = this;
          if (child.id) elements.set(String(child.id), child);
          return child;
        },
        removeChild(child: Record<string, unknown>) {
          const arr = this.children as Array<Record<string, unknown>>;
          const idx = arr.indexOf(child);
          if (idx >= 0) arr.splice(idx, 1);
          child.parentNode = null;
          return child;
        },
      };
      createdElements.push(node);
      return node;
    };

    const windowObj: Record<string, unknown> = {
      innerWidth: 1000,
      innerHeight: 700,
      location: { search: options.query ?? '?autoconnect=true&resize=scale&pointer_mode=trackpad&view_only=false' },
      parent: {
        postMessage: (msg: unknown) => postedParent.push(msg),
      },
      RokBotVNCBridge: {
        onHaptic: (json: string) => androidHaptics.push(json),
        onEvent: (json: string) => androidEvents.push(json),
        onState: (json: string) => androidStates.push(json),
      },
      webkit: {
        messageHandlers: {
          rokbotVnc: {
            postMessage: (msg: unknown) => iosMessages.push(msg),
          },
        },
      },
      addEventListener: () => {},
      dispatchEvent: () => true,
    };
    windowObj.window = windowObj;

    let nowMs = 1000;
    const documentObj: Record<string, unknown> = {
      readyState: 'complete',
      visibilityState: 'visible',
      documentElement: {
        classList: {
          contains: (c: string) => classSet.has(c),
        },
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 700 }),
      },
      body: {
        appendChild(child: Record<string, unknown>) {
          bodyChildren.push(child);
          child.parentNode = documentObj.body as Record<string, unknown>;
          if (child.id) elements.set(String(child.id), child);
          return child;
        },
      },
      createElement: (tag: string) => makeDomNode(tag),
      getElementById: (id: string) => elements.get(id) ?? null,
      querySelector: (sel: string) => (sel.includes('canvas') ? canvasEl : null),
      addEventListener: (type: string, fn: (e: Record<string, unknown>) => void) => {
        (docListeners[type] ||= []).push(fn);
      },
    };

    const sandbox: Record<string, unknown> = {
      window: windowObj,
      document: documentObj,
      URLSearchParams,
      performance: { now: () => nowMs },
      Event: class MockEvent {
        constructor(public type: string) {}
      },
      CustomEvent: class MockCustomEvent {
        constructor(public type: string) {}
      },
      KeyboardEvent: class MockKeyboardEvent {
        key: string;
        code: string;
        ctrlKey: boolean;
        altKey: boolean;
        shiftKey: boolean;
        metaKey: boolean;
        keysym?: number;
        constructor(public type: string, init: Record<string, unknown> = {}) {
          this.key = String(init.key ?? '');
          this.code = String(init.code ?? '');
          this.ctrlKey = Boolean(init.ctrlKey);
          this.altKey = Boolean(init.altKey);
          this.shiftKey = Boolean(init.shiftKey);
          this.metaKey = Boolean(init.metaKey);
        }
      },
      MouseEvent: class MockMouseEvent {
        clientX: number;
        clientY: number;
        button: number;
        buttons: number;
        constructor(public type: string, init: Record<string, unknown> = {}) {
          this.clientX = Number(init.clientX ?? 0);
          this.clientY = Number(init.clientY ?? 0);
          this.button = Number(init.button ?? 0);
          this.buttons = Number(init.buttons ?? 0);
        }
      },
      WheelEvent: class MockWheelEvent {
        deltaX: number;
        deltaY: number;
        clientX: number;
        clientY: number;
        constructor(public type: string, init: Record<string, unknown> = {}) {
          this.deltaX = Number(init.deltaX ?? 0);
          this.deltaY = Number(init.deltaY ?? 0);
          this.clientX = Number(init.clientX ?? 0);
          this.clientY = Number(init.clientY ?? 0);
        }
      },
      MutationObserver: class MockMutationObserver {
        constructor(cb: () => void) {
          mutationCallbacks.push(cb);
        }
        observe() {}
      },
      ResizeObserver: class MockResizeObserver {
        observe() {}
      },
      setTimeout,
      clearTimeout,
      requestAnimationFrame: (cb: (ts: number) => void) => {
        rafSeq += 1;
        rafQueue.push(cb);
        return rafSeq;
      },
      cancelAnimationFrame: (id: number) => {
        cancelledRafs.push(id);
      },
    };

    vm.runInNewContext(extractBridgeScript(), sandbox);

    return {
      exec: windowObj.__rokbotVncExec as (cmd: Record<string, unknown>) => any,
      api: windowObj.__rokbotVnc as Record<string, (...args: unknown[]) => unknown>,
      canvasEl,
      cbEl,
      voEl,
      rsEl,
      connectBtnEl,
      classSet,
      attrs,
      documentObj,
      docListeners,
      mutationCallbacks,
      rafQueue,
      cancelledRafs,
      createdElements,
      dispatchedCanvasEvents,
      dispatchedClipboardEvents,
      postedParent,
      androidEvents,
      androidHaptics,
      androidStates,
      iosMessages,
      setNow: (ms: number) => {
        nowMs = ms;
      },
    };
  }

  it('encodes BMP Unicode keysyms (0x01000000 | cp) and falls back to clipboard+Ctrl+V for astral/emoji', () => {
    expect(encodeX11UnicodeKeysym(0x41)).toBeNull();
    expect(encodeX11UnicodeKeysym(0x00e9)).toBeNull();
    expect(encodeX11UnicodeKeysym(0x0100)).toBe(0x01000100);
    expect(encodeX11UnicodeKeysym(0x4e2d)).toBe(0x01004e2d);
    expect(encodeX11UnicodeKeysym(0xffff)).toBe(0x0100ffff);
    expect(encodeX11UnicodeKeysym(0xd800)).toBeNull();
    expect(encodeX11UnicodeKeysym(0x1f680)).toBeNull();

    expect(requiresClipboardFallback('你好世界')).toBe(false);
    expect(requiresClipboardFallback('hello 🚀')).toBe(true);
    expect(requiresClipboardFallback('👍🏽')).toBe(true);

    const sb = createBridgeSandbox();

    // BMP CJK text injection preserves characters and attaches X11 Unicode keysyms
    const cjkRes = sb.exec({ rokbotVncCmd: 'typeText', text: '中文' });
    expect(cjkRes.ok).toBe(true);
    expect(cjkRes.keysyms).toEqual([0x01004e2d, 0x01006587]);
    const cjkDowns = sb.dispatchedCanvasEvents.filter((e) => e.type === 'keydown');
    expect(cjkDowns.map((e) => e.key)).toEqual(['中', '文']);
    expect(cjkDowns.map((e) => e.keysym)).toEqual([0x01004e2d, 0x01006587]);

    // sendKeySym with X11 Unicode keysym decodes back cleanly
    sb.dispatchedCanvasEvents.length = 0;
    const symRes = sb.exec({ rokbotVncCmd: 'sendKeySym', keysym: 0x01006c49 });
    expect(symRes.ok).toBe(true);
    expect(sb.dispatchedCanvasEvents[0]!.key).toBe('汉');
    expect(sb.dispatchedCanvasEvents[0]!.keysym).toBe(0x01006c49);

    // Emoji / astral text transparently falls back to clipboard-write + Ctrl+V
    sb.dispatchedCanvasEvents.length = 0;
    const emojiRes = sb.exec({ rokbotVncCmd: 'typeText', text: 'Hi 🚀' });
    expect(emojiRes.ok).toBe(true);
    expect(emojiRes.method).toBe('clipboard');
    expect(sb.cbEl.value).toBe('Hi 🚀');
    expect(sb.dispatchedClipboardEvents).toContain('input');
    expect(sb.dispatchedCanvasEvents.some((e) => e.type === 'keydown' && e.key === 'Control' && e.ctrlKey === true)).toBe(true);
    expect(sb.dispatchedCanvasEvents.some((e) => e.type === 'keydown' && e.key === 'v' && e.ctrlKey === true)).toBe(true);
  });

  it('supports clipboard round-trip (copySelection and pasteText with autoPaste)', async () => {
    const sb = createBridgeSandbox();

    // pasteText with autoPaste !== false writes clipboard AND sends Ctrl+V
    const pasteRes = sb.exec({ rokbotVncCmd: 'pasteText', text: 'paste me!' });
    expect(pasteRes).toEqual({ ok: true, pasted: true, length: 9 });
    expect(sb.cbEl.value).toBe('paste me!');
    expect(sb.dispatchedCanvasEvents.some((e) => e.type === 'keydown' && e.key === 'v' && e.ctrlKey === true)).toBe(true);

    // pasteText with autoPaste: false only writes clipboard without Ctrl+V
    sb.dispatchedCanvasEvents.length = 0;
    const clipOnlyRes = sb.exec({ rokbotVncCmd: 'pasteText', text: 'clip only', autoPaste: false });
    expect(clipOnlyRes).toEqual({ ok: true, pasted: false, length: 9 });
    expect(sb.cbEl.value).toBe('clip only');
    expect(sb.dispatchedCanvasEvents).toHaveLength(0);

    // copySelection sends Ctrl+C, waits ~120ms for ServerCutText sync, returns freshly copied text
    sb.dispatchedCanvasEvents.length = 0;
    const copyPromise = sb.exec({ rokbotVncCmd: 'copySelection', requestId: 'req-1' });
    expect(sb.dispatchedCanvasEvents.some((e) => e.type === 'keydown' && e.key === 'Control' && e.ctrlKey === true)).toBe(true);
    expect(sb.dispatchedCanvasEvents.some((e) => e.type === 'keydown' && e.key === 'c' && e.ctrlKey === true)).toBe(true);

    // Simulate ServerCutText updating #noVNC_clipboard_text within the 120ms wait window
    setTimeout(() => {
      sb.cbEl.value = 'freshly copied text';
    }, 30);

    const copyResult = await copyPromise;
    expect(copyResult).toEqual({ ok: true, text: 'freshly copied text', changed: true });
    expect(sb.postedParent.some((m: any) => m?.event === 'copySelection' && m?.text === 'freshly copied text')).toBe(true);
    expect(sb.androidHaptics.some((j) => JSON.parse(j).haptic === 'success')).toBe(true);
  });

  it('fixes trackpad double-tap (dblclick), double-tap-hold drag, 2-finger wheel scroll inertia, and watchClick ripple', () => {
    const sb = createBridgeSandbox();
    const touchEvt = (touches: Array<{ clientX: number; clientY: number }>) => ({
      target: sb.canvasEl,
      touches,
      preventDefault: () => {},
      stopImmediatePropagation: () => {},
    });

    // 1. Trackpad double-tap dispatches dblclick
    sb.setNow(1000);
    sb.docListeners.touchstart![0]!(touchEvt([{ clientX: 500, clientY: 350 }]));
    sb.setNow(1060);
    sb.docListeners.touchend![0]!(touchEvt([]));
    sb.setNow(1160);
    sb.docListeners.touchstart![0]!(touchEvt([{ clientX: 502, clientY: 351 }]));
    sb.setNow(1210);
    sb.docListeners.touchend![0]!(touchEvt([]));
    expect(sb.dispatchedCanvasEvents.some((e) => e.type === 'dblclick')).toBe(true);

    // 2. Trackpad double-tap-hold + move initiates drag without dblclick
    sb.dispatchedCanvasEvents.length = 0;
    sb.setNow(2000);
    sb.docListeners.touchstart![0]!(touchEvt([{ clientX: 500, clientY: 350 }]));
    sb.setNow(2050);
    sb.docListeners.touchend![0]!(touchEvt([]));
    sb.setNow(2140);
    sb.docListeners.touchstart![0]!(touchEvt([{ clientX: 500, clientY: 350 }]));
    sb.setNow(2180);
    sb.docListeners.touchmove![0]!(touchEvt([{ clientX: 560, clientY: 380 }]));
    sb.setNow(2230);
    sb.docListeners.touchend![0]!(touchEvt([]));
    expect(sb.dispatchedCanvasEvents.some((e) => e.type === 'mousedown' && e.buttons === 1)).toBe(true);
    expect(sb.dispatchedCanvasEvents.some((e) => e.type === 'mousemove' && e.buttons === 1)).toBe(true);
    expect(sb.dispatchedCanvasEvents.some((e) => e.type === 'mouseup')).toBe(true);
    expect(sb.dispatchedCanvasEvents.some((e) => e.type === 'dblclick')).toBe(false);

    // 3. 2-finger wheel scroll inertia when zoom <= 1.02, cancelled on next touchstart
    sb.dispatchedCanvasEvents.length = 0;
    sb.rafQueue.length = 0;
    sb.setNow(3000);
    sb.docListeners.touchstart![0]!(touchEvt([{ clientX: 480, clientY: 350 }, { clientX: 520, clientY: 350 }]));
    sb.setNow(3020);
    sb.docListeners.touchmove![0]!(touchEvt([{ clientX: 480, clientY: 300 }, { clientX: 520, clientY: 300 }]));
    sb.setNow(3030);
    sb.docListeners.touchend![0]!(touchEvt([]));

    const directWheelCount = sb.dispatchedCanvasEvents.filter((e) => e.type === 'wheel').length;
    expect(directWheelCount).toBe(1);
    expect(sb.rafQueue.length).toBeGreaterThan(0);

    // Step one inertia RAF frame -> emits decaying wheel event
    sb.setNow(3046);
    sb.rafQueue.shift()!(3046);
    expect(sb.dispatchedCanvasEvents.filter((e) => e.type === 'wheel').length).toBe(2);

    // Next touchstart cancels pending scroll inertia RAF
    const cancelledBefore = sb.cancelledRafs.length;
    sb.docListeners.touchstart![0]!(touchEvt([{ clientX: 500, clientY: 350 }]));
    expect(sb.cancelledRafs.length).toBeGreaterThan(cancelledBefore);
    sb.docListeners.touchend![0]!(touchEvt([]));

    // 4. Watch mode tap emits watchClick + visual ripple + tap haptic
    sb.exec({ rokbotVncCmd: 'setViewOnly', value: true });
    sb.postedParent.length = 0;
    sb.createdElements.length = 0;
    sb.setNow(4000);
    sb.docListeners.touchstart![0]!(touchEvt([{ clientX: 420, clientY: 260 }]));
    sb.setNow(4050);
    sb.docListeners.touchend![0]!(touchEvt([]));
    expect(sb.postedParent.some((m: any) => m?.event === 'watchClick')).toBe(true);
    expect(sb.createdElements.some((el) => String(el.className || '').includes('rokbot-vnc-ripple watch'))).toBe(true);
    expect(sb.androidHaptics.some((j) => JSON.parse(j).haptic === 'tap')).toBe(true);
  });

  it('activates holdFrame on disconnect, auto-reconnects on visibilitychange, and posts structured haptics across Android/iOS/Web', () => {
    const sb = createBridgeSandbox();

    // Simulate WebSocket drop after initial connection
    sb.classSet.delete('noVNC_connected');
    for (const cb of sb.mutationCallbacks) cb();

    expect(sb.attrs.get('data-rokbot-hold-frame')).toBe('1');
    const holdEl = sb.createdElements.find((el) => el.id === 'rokbot-vnc-hold-frame');
    expect(holdEl).toBeTruthy();
    expect(holdEl!.src).toBe('data:image/png;base64,HOLD_FRAME_PNG');
    expect(sb.postedParent.some((m: any) => m?.event === 'reconnecting' && m?.holdFrame === true)).toBe(true);
    expect(sb.iosMessages.some((m: any) => m?.event === 'reconnecting' && m?.holdFrame === true)).toBe(true);
    expect(sb.androidEvents.some((j) => JSON.parse(j).event === 'reconnecting')).toBe(true);

    // visibilitychange to visible while disconnected triggers auto-reconnect
    sb.documentObj.visibilityState = 'visible';
    sb.docListeners.visibilitychange![0]!({});
    expect(sb.connectBtnEl.clicked).toBe(1);

    // Reconnect clears holdFrame and emits reconnected + success haptic
    sb.classSet.add('noVNC_connected');
    for (const cb of sb.mutationCallbacks) cb();
    expect(sb.attrs.get('data-rokbot-hold-frame')).toBe('0');
    expect((holdEl!.style as Record<string, unknown>).display).toBe('none');
    expect(sb.postedParent.some((m: any) => m?.event === 'reconnected' && m?.holdFrame === false)).toBe(true);
    expect(sb.iosMessages.some((m: any) => m?.event === 'haptic' && m?.haptic === 'success')).toBe(true);

    // Unknown command emits error haptic across all 3 channels
    sb.exec({ rokbotVncCmd: 'nonExistentAction' });
    expect(sb.postedParent.some((m: any) => m?.event === 'haptic' && m?.haptic === 'error')).toBe(true);
    expect(sb.iosMessages.some((m: any) => m?.event === 'haptic' && m?.haptic === 'error')).toBe(true);
    expect(sb.androidHaptics.some((j) => JSON.parse(j).haptic === 'error')).toBe(true);

    // Detent haptic on zoom reset
    sb.exec({ rokbotVncCmd: 'resetZoom' });
    expect(sb.postedParent.some((m: any) => m?.event === 'haptic' && m?.haptic === 'detent')).toBe(true);
  });

  it('maps zoomed touch coordinates accurately in unscaled canvas space, avoids capture overlay deadlock, resyncs viewOnly on connect, and allows 360ms trackpad taps', () => {
    // 1. Zoom 2.0x coordinate mapping (both direct and trackpad modes)
    const sb = createBridgeSandbox({ query: '?autoconnect=true&resize=scale&pointer_mode=direct&view_only=false' });
    const stageW = 1000;
    const stageH = 700;
    const baseScale = Math.min(stageW / 1280, stageH / 800); // 0.78125
    const unscaledW = Math.round(1280 * baseScale); // 1000
    const unscaledH = Math.round(800 * baseScale); // 625
    let currentZoom = 1;
    sb.canvasEl.style = { width: `${unscaledW}px`, height: `${unscaledH}px`, transform: '', transformOrigin: '' };
    sb.canvasEl.getBoundingClientRect = () => {
      const w = unscaledW * currentZoom;
      const h = unscaledH * currentZoom;
      return { left: (stageW - w) / 2, top: (stageH - h) / 2, width: w, height: h };
    };

    const windowListeners: Record<string, Array<(e: Record<string, unknown>) => void>> = {};
    const origWinAdd = (sb as unknown as { documentObj: unknown }).documentObj;
    void origWinAdd;

    // Set zoom to 2.0x
    sb.exec({ rokbotVncCmd: 'setZoom', scale: 2.0 });
    currentZoom = 2.0;

    // Tap framebuffer (640, 400) — exact center, and (560, 764) — bottom dock
    const rect2 = (sb.canvasEl.getBoundingClientRect as () => { left: number; top: number; width: number; height: number })();
    const tapX = rect2.left + (560 / 1280) * rect2.width;
    const tapY = rect2.top + (764 / 800) * rect2.height;

    const touchEvt = (target: unknown, touches: Array<{ clientX: number; clientY: number }>) => ({
      target,
      touches,
      preventDefault: () => {},
      stopImmediatePropagation: () => {},
    });

    sb.dispatchedCanvasEvents.length = 0;
    sb.setNow(1000);
    sb.docListeners.touchstart![0]!(touchEvt(sb.canvasEl, [{ clientX: tapX, clientY: tapY }]));
    sb.setNow(1060);
    sb.docListeners.touchend![0]!(touchEvt(sb.canvasEl, []));

    const md = sb.dispatchedCanvasEvents.find((e) => e.type === 'mousedown')!;
    expect(md).toBeTruthy();
    // Simulate noVNC's clientToElement + Display.absX/Y (divides by unscaled display._scale = unscaledW / 1280)
    const novncScale = unscaledW / 1280;
    const mappedFbX = (Number(md.clientX) - rect2.left) / novncScale;
    const mappedFbY = (Number(md.clientY) - rect2.top) / novncScale;
    expect(mappedFbX).toBeCloseTo(560, 0);
    expect(mappedFbY).toBeCloseTo(764, 0);

    // 2. Trackpad mode allows 360ms single-tap (< LONG_PRESS_MS = 480ms)
    sb.exec({ rokbotVncCmd: 'setPointerMode', mode: 'trackpad' });
    sb.dispatchedCanvasEvents.length = 0;
    sb.setNow(2000);
    sb.docListeners.touchstart![0]!(touchEvt(sb.canvasEl, [{ clientX: 500, clientY: 350 }]));
    sb.setNow(2360);
    sb.docListeners.touchend![0]!(touchEvt(sb.canvasEl, []));
    expect(sb.dispatchedCanvasEvents.filter((e) => e.type === 'mousedown')).toHaveLength(1);
    expect(sb.dispatchedCanvasEvents.filter((e) => e.type === 'mouseup')).toHaveLength(1);

    // 3. #noVNC_mouse_capture_elem is treated as a stage event and cleared on mousedown/mouseup
    const captureElem = { id: 'noVNC_mouse_capture_elem', style: { display: '' } };
    (sb.documentObj as { getElementById: (id: string) => unknown }).getElementById = ((orig) => (id: string) =>
      id === 'noVNC_mouse_capture_elem' ? captureElem : orig(id))(
      (sb.documentObj as { getElementById: (id: string) => unknown }).getElementById,
    );
    let prevented = false;
    sb.docListeners.touchstart![0]!({
      target: captureElem,
      touches: [{ clientX: 500, clientY: 350 }],
      preventDefault: () => {
        prevented = true;
      },
      stopImmediatePropagation: () => {},
    });
    expect(prevented).toBe(true);
    sb.setNow(2400);
    sb.docListeners.touchend![0]!({
      target: captureElem,
      touches: [],
      preventDefault: () => {},
      stopImmediatePropagation: () => {},
    });
    expect(captureElem.style.display).toBe('none');
    void windowListeners;

    // 4. Pre-connect setViewOnly(false) re-dispatches change once noVNC_connected becomes true
    const preSb = createBridgeSandbox({
      initialConnected: false,
      query: '?autoconnect=true&resize=scale&pointer_mode=trackpad&view_only=true',
    });
    let changeCount = 0;
    preSb.voEl.dispatchEvent = () => {
      changeCount += 1;
      return true;
    };
    preSb.exec({ rokbotVncCmd: 'setViewOnly', value: false });
    expect(preSb.voEl.checked).toBe(false);
    const changesBeforeConnect = changeCount;
    preSb.classSet.add('noVNC_connected');
    for (const cb of preSb.mutationCallbacks) cb();
    expect(changeCount).toBeGreaterThan(changesBeforeConnect);
  });
});
