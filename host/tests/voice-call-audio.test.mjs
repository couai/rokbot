import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, stat, utimes } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pcmWav, prepareAsrWav } from '../server/voice-audio.mjs';
import { cleanTranscriptText } from '../server/speech-providers.mjs';
import { VoiceCallAudioCache } from '../server/voice-call-audio.mjs';

const require = createRequire(import.meta.url);
const { installVoiceCallReplay } = require('../../mac/clients/desktop/voice-call-replay.cjs');
const dependencies = existsSync(new URL('../server/node_modules/ws/package.json', import.meta.url));

function sinePcm16({ freqHz = 800, sampleRate = 24_000, durationSec = 0.05, amplitude = 0.4 } = {}) {
  const frames = Math.round(sampleRate * durationSec);
  const buf = Buffer.allocUnsafe(frames * 2);
  for (let i = 0; i < frames; i++) {
    buf.writeInt16LE(Math.round(amplitude * 32767 * Math.sin(2 * Math.PI * freqHz * i / sampleRate)), i * 2);
  }
  return buf;
}

test('prepareAsrWav downsamples 24 kHz PCM into a valid 16 kHz mono WAV', () => {
  const pcm24k = sinePcm16({ freqHz: 440, sampleRate: 24_000, durationSec: 0.25 });
  const wav16k = prepareAsrWav(pcm24k);
  assert.equal(wav16k.toString('latin1', 0, 4), 'RIFF');
  assert.equal(wav16k.toString('latin1', 8, 12), 'WAVE');
  assert.equal(wav16k.readUInt32LE(24), 16_000);
  assert.equal(wav16k.readUInt16LE(22), 1);
  assert.equal(wav16k.readUInt16LE(34), 16);
  const samples16k = (wav16k.length - 44) / 2;
  assert.ok(Math.abs(samples16k - 4000) <= 4, `expected ~4000 samples at 16 kHz, got ${samples16k}`);
});

test('VoiceCallAudioCache handles put/get, TTL expiration, and maxBytes eviction', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-voice-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let nowMs = 1_000_000;
  const wavA = pcmWav(sinePcm16({ durationSec: 0.1 }), { sampleRate: 24_000 });
  const wavB = pcmWav(sinePcm16({ durationSec: 0.1, freqHz: 600 }), { sampleRate: 24_000 });

  const cache = new VoiceCallAudioCache(dir, {
    ttlMs: 1000,
    maxBytes: wavA.length + 100,
    now: () => nowMs,
  });

  assert.equal(await cache.put({ agentId: 'bot-1', speaker: 'assistant', text: '第一句   测试' }, wavA), true);
  // Whitespace normalization hits the same entry.
  const hitA = await cache.get({ agentId: 'bot-1', speaker: 'assistant', text: ' 第一句 测试 ' });
  assert.ok(hitA && hitA.equals(wavA));

  // Putting wavB triggers maxBytes eviction of oldest wavA.
  const pathA = cache.entryPath({ agentId: 'bot-1', speaker: 'assistant', text: '第一句 测试' });
  await utimes(pathA, new Date(nowMs - 500), new Date(nowMs - 500));
  await cache.put({ agentId: 'bot-1', speaker: 'assistant', text: '第二句' }, wavB);
  await cache.prune();
  assert.equal(await cache.get({ agentId: 'bot-1', speaker: 'assistant', text: '第一句 测试' }), null);
  assert.ok((await cache.get({ agentId: 'bot-1', speaker: 'assistant', text: '第二句' }))?.equals(wavB));

  // Advancing time past TTL expires wavB on next read.
  const pathB = cache.entryPath({ agentId: 'bot-1', speaker: 'assistant', text: '第二句' });
  const stB = await stat(pathB);
  nowMs = stB.mtimeMs + 2000;
  assert.equal(await cache.get({ agentId: 'bot-1', speaker: 'assistant', text: '第二句' }), null);
});

test('POST /local/voice/replay serves cached WAV and falls back to TTS when assistant cache misses or expires', { skip: !dependencies && 'run npm ci --prefix host/server' }, async t => {
  const { createSelfHostServer } = await import('../server/index.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-voice-replay-'));
  const testAgentId = '00000000-0000-4000-8000-000000000001';
  const core = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url?.includes('/api/listAgents')) return res.end(JSON.stringify([{ id: testAgentId, name: 'Demo Bot' }]));
    res.end('null');
  });
  await new Promise(resolve => core.listen(0, '127.0.0.1', resolve));
  const coreUrl = `http://127.0.0.1:${core.address().port}`;

  let ttsCalls = 0;
  const wavFresh = pcmWav(sinePcm16({ freqHz: 880, sampleRate: 48_000, durationSec: 0.05 }), { sampleRate: 48_000 });
  const ttsOrigin = await new Promise(resolve => {
    const srv = createServer((_req, res) => {
      ttsCalls += 1;
      res.writeHead(200, { 'content-type': 'audio/wav' });
      res.end(wavFresh);
    });
    srv.listen(0, '127.0.0.1', () => {
      t.after(() => new Promise(r => srv.close(r)));
      resolve(`http://127.0.0.1:${srv.address().port}`);
    });
  });

  const host = await createSelfHostServer({ dataDir: dir, hostUrl: coreUrl, vncUrl: coreUrl, forkVncUrl: coreUrl, internalToken: 'e'.repeat(40) });
  await host.start(0, '127.0.0.1');
  t.after(async () => {
    await host.close();
    await new Promise(resolve => core.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  const origin = `http://127.0.0.1:${host.server.address().port}`;
  await host.auth.setup(host.auth.setupKey, 'AdminPass123');
  const login = await fetch(`${origin}/admin/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ password: 'AdminPass123' }),
  });
  const cookie = login.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  await fetch(`${origin}/admin/api/voice`, {
    method: 'PUT', headers: { 'content-type': 'application/json', 'x-rokbot-csrf': '1', cookie },
    body: JSON.stringify({ enabled: true, tts: {
      provider: 'openai', endpoint: `${ttsOrigin}/v1/audio/speech`, apiKey: 'fixture-key', model: 'demo-tts', voice: 'alloy', speed: 1,
    } }),
  });

  const { pairingKey } = await host.auth.createPairing();
  const paired = await host.auth.pair({ pairingKey, deviceName: 'Win Desktop', platform: 'desktop' });
  const authHeaders = { 'content-type': 'application/json', authorization: `Bearer ${paired.token}` };

  // Seed user & assistant cache entries directly in dataDir/voice-call-audio.
  const cache = new VoiceCallAudioCache(dir);
  const cachedAssistantWav = pcmWav(sinePcm16({ freqHz: 500, sampleRate: 24_000, durationSec: 0.05 }), { sampleRate: 24_000 });
  const cachedUserWav = pcmWav(sinePcm16({ freqHz: 300, sampleRate: 16_000, durationSec: 0.05 }), { sampleRate: 16_000 });
  await cache.put({ agentId: testAgentId, speaker: 'assistant', text: '已缓存的回复' }, cachedAssistantWav);
  await cache.put({ agentId: testAgentId, speaker: 'user', text: '我刚才说的话' }, cachedUserWav);

  // 1. Assistant cache hit -> no TTS request
  const hitRes = await fetch(`${origin}/local/voice/replay`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ agentId: testAgentId, speaker: 'assistant', text: '已缓存的回复' }),
  });
  assert.equal(hitRes.status, 200);
  const hitBody = await hitRes.json();
  assert.equal(hitBody.cache, 'hit');
  assert.equal(hitBody.audioBase64, cachedAssistantWav.toString('base64'));
  assert.equal(ttsCalls, 0);

  // 2. Assistant cache miss/expired -> re-synthesizes and caches for subsequent click
  const missRes = await fetch(`${origin}/local/voice/replay`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ agentId: testAgentId, speaker: 'assistant', text: '缓存已过期需要重合成' }),
  });
  assert.equal(missRes.status, 200);
  const missBody = await missRes.json();
  assert.equal(missBody.cache, 'miss');
  assert.equal(missBody.audioBase64, wavFresh.toString('base64'));
  assert.equal(ttsCalls, 1);

  const secondClickRes = await fetch(`${origin}/local/voice/replay`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ agentId: testAgentId, speaker: 'assistant', text: '缓存已过期需要重合成' }),
  });
  assert.equal((await secondClickRes.json()).cache, 'hit');
  assert.equal(ttsCalls, 1);

  // 3. User cache hit vs missing
  const userHit = await fetch(`${origin}/local/voice/replay`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ agentId: testAgentId, speaker: 'user', text: '我刚才说的话' }),
  });
  assert.equal(userHit.status, 200);
  assert.equal((await userHit.json()).audioBase64, cachedUserWav.toString('base64'));

  const userMiss = await fetch(`${origin}/local/voice/replay`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ agentId: testAgentId, speaker: 'user', text: '早年过期原声' }),
  });
  assert.equal(userMiss.status, 404);
});

test('voice-call-replay UI attaches replay buttons to receipt turns and invokes replay handler', async () => {
  function makeElement(tag, attrs = {}) {
    const el = {
      tagName: tag.toUpperCase(),
      attributes: { ...attrs },
      children: [],
      listeners: {},
      classList: {
        _set: new Set(),
        add(...xs) { xs.forEach(x => this._set.add(x)); },
        remove(...xs) { xs.forEach(x => this._set.delete(x)); },
        contains(x) { return this._set.has(x); },
      },
      style: {},
      textContent: '',
      innerHTML: '',
      isConnected: true,
      parentNode: null,
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return Object.hasOwn(this.attributes, k) ? this.attributes[k] : null; },
      appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
      querySelector(sel) {
        if (sel === '[dir="auto"]') return this.children.find(c => c.getAttribute('dir') === 'auto') ?? null;
        return null;
      },
      closest() { return null; },
    };
    return el;
  }

  const assistantTurn = makeElement('div', { 'data-nest': 'card', 'data-speaker': 'assistant' });
  const textNode = makeElement('div', { dir: 'auto' });
  textNode.textContent = '你好，这是通话回放测试。';
  assistantTurn.appendChild(textNode);

  const head = makeElement('head');
  const body = makeElement('body');
  const fakeDoc = {
    head,
    body,
    getElementById: () => null,
    createElement: (tag) => makeElement(tag),
    querySelectorAll: (sel) => (sel.includes('data-speaker') ? [assistantTurn] : []),
    querySelector: () => null,
  };

  const replayed = [];
  let played = 0;
  class FakeAudio {
    constructor(url) { this.url = url; this.listeners = {}; }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    play() { played += 1; return Promise.resolve(); }
    pause() {}
  }
  const fakeWin = {
    atob: (b64) => Buffer.from(b64, 'base64').toString('latin1'),
    Blob: class { constructor(parts, opts) { this.parts = parts; this.type = opts?.type; } },
    URL: { createObjectURL: () => 'blob:fake-wav', revokeObjectURL: () => {} },
    Audio: FakeAudio,
    requestAnimationFrame: (fn) => fn(),
  };

  const controller = installVoiceCallReplay({
    document: fakeDoc,
    window: fakeWin,
    locale: 'zh-CN',
    getViewingAgentId: () => 'bot-9',
    replay: async (payload) => {
      replayed.push(payload);
      return { audioBase64: Buffer.from('RIFFdemo').toString('base64'), mimeType: 'audio/wav' };
    },
  });

  const btn = assistantTurn.children.find(c => c.tagName === 'BUTTON');
  assert.ok(btn);
  assert.equal(btn.getAttribute('data-speaker'), 'assistant');
  for (const fn of btn.listeners.click) fn({ stopPropagation() {} });
  await new Promise(r => setTimeout(r, 10));

  assert.deepEqual(replayed, [{ agentId: 'bot-9', speaker: 'assistant', text: '你好，这是通话回放测试。' }]);
  assert.equal(played, 1);
  controller.destroy();
});

test('cleanTranscriptText strips <|speaker:0|> tokens and sound-effect bracket markers', () => {
  assert.equal(cleanTranscriptText('<|speaker:0|> 现在测试一下打断。'), '现在测试一下打断。');
  assert.equal(cleanTranscriptText('<|speaker:1|>   你好，[电话中的声音] 听得见吗？[混响]'), '你好， 听得见吗？');
  assert.equal(cleanTranscriptText('<|speaker:0|>[背景音乐]'), '');
  assert.equal(cleanTranscriptText(null), '');
});
