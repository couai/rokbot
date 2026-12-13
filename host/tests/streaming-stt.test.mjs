import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createSelfHostServer } from '../server/index.mjs';
import { encodeConnectFrame, parseSttClientWire, pcm16ToWav } from '../server/streaming-stt.mjs';

function encodeVarint(n) {
  const bytes = [];
  let v = n >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function encodeLengthField(fieldNo, buf) {
  return Buffer.concat([encodeVarint((fieldNo << 3) | 2), encodeVarint(buf.length), buf]);
}

function encodeConfigWire(sampleRateHz = 16000) {
  const sub = Buffer.concat([encodeVarint((4 << 3) | 0), encodeVarint(sampleRateHz)]);
  return encodeLengthField(1, sub);
}

function encodeAudioWire(pcmBuf) {
  return encodeLengthField(2, encodeLengthField(1, pcmBuf));
}

function encodeControlWire(code) {
  return encodeLengthField(3, Buffer.concat([encodeVarint((1 << 3) | 0), encodeVarint(code)]));
}

function decodeAllConnectFrames(buf) {
  const frames = [];
  let pos = 0;
  while (pos + 5 <= buf.length) {
    const flags = buf[pos];
    const len = buf.readUInt32BE(pos + 1);
    const json = JSON.parse(buf.subarray(pos + 5, pos + 5 + len).toString('utf8'));
    frames.push({ flags, json });
    pos += 5 + len;
  }
  assert.equal(pos, buf.length, 'buffer should end cleanly on Connect frame boundary');
  return frames;
}

test('SttClientWire protobuf decoder & pcm16ToWav produce valid frames and WAV header', () => {
  const samplePcm = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]);
  const wire = Buffer.concat([encodeConfigWire(24000), encodeAudioWire(samplePcm)]);
  const parsed = parseSttClientWire(wire);
  assert.equal(parsed.config.sampleRateHz, 24000);
  assert.equal(Buffer.compare(parsed.pcm16, samplePcm), 0);

  const stop = parseSttClientWire(encodeControlWire(1));
  assert.equal(stop.control, 1);

  const wav = pcm16ToWav(samplePcm, 16000);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt32LE(40), samplePcm.length);
  assert.equal(wav.length, 44 + samplePcm.length);
});

test('#7b StreamSttSSE + BidiAppend streams Connect frames and final transcript via Speech provider', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rokbot-stt-'));
  let mockSpeech = null;
  let app = null;
  t.after(async () => {
    await app?.close?.().catch(() => {});
    if (mockSpeech) await new Promise(r => mockSpeech.close(r));
    await rm(dir, { recursive: true, force: true });
  });

  let receivedWavSize = 0;
  mockSpeech = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    receivedWavSize = Buffer.concat(chunks).length;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ text: 'hello streaming dictation' }));
  });
  await new Promise(r => mockSpeech.listen(0, '127.0.0.1', r));
  const speechEndpoint = `http://127.0.0.1:${mockSpeech.address().port}/v1/audio/transcriptions`;

  app = await createSelfHostServer({ dataDir: dir, hostUrl: 'http://127.0.0.1:19999', modelAutoSync: false });
  await app.speech.save({ enabled: true, provider: 'openai', endpoint: speechEndpoint, apiKey: 'test-key', model: 'whisper-1' });
  await app.start(0, '127.0.0.1');
  await app.auth.setup(app.auth.setupKey, 'secret-admin-pass-123');
  const pairKey = await app.auth.createPairing();
  const device = await app.auth.pair({ pairingKey: pairKey.pairingKey, deviceName: 'Phone', platform: 'ios' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const authHeader = `Bearer ${device.token}`;

  const requestId = 'stt-req-1';
  const streamPromise = fetch(`${base}/aiserver.v1.AiService/StreamSttSSE`, {
    method: 'POST',
    headers: { 'content-type': 'application/connect+json', authorization: authHeader },
    body: encodeConnectFrame(0x00, { requestId }),
  });

  // Give StreamSttSSE a brief tick to open, then append config + audio + STOP
  await new Promise(r => setTimeout(r, 40));
  const pcmChunk = Buffer.alloc(3200, 0x11);
  const append1 = await fetch(`${base}/aiserver.v1.BidiService/BidiAppend`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: authHeader },
    body: JSON.stringify({
      requestId,
      appendSeqno: '1',
      dataBinary: Buffer.concat([encodeConfigWire(16000), encodeAudioWire(pcmChunk)]).toString('base64'),
    }),
  });
  assert.equal(append1.status, 200);

  const appendStop = await fetch(`${base}/aiserver.v1.BidiService/BidiAppend`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: authHeader },
    body: JSON.stringify({
      requestId,
      appendSeqno: '2',
      dataBinary: encodeControlWire(1).toString('base64'),
    }),
  });
  assert.equal(appendStop.status, 200);

  const sseRes = await streamPromise;
  assert.equal(sseRes.status, 200);
  const rawFrames = Buffer.from(await sseRes.arrayBuffer());
  const frames = decodeAllConnectFrames(rawFrames);

  assert.equal(frames[0].flags, 0x00);
  assert.equal(frames[0].json.sessionStarted, true);
  assert.equal(frames[1].flags, 0x00);
  assert.equal(frames[1].json.isFinal, true);
  assert.equal(frames[1].json.text, 'hello streaming dictation');
  assert.equal(frames[2].flags, 0x02);
  assert.ok(receivedWavSize > pcmChunk.length);
});
