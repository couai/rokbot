import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ModelOAuthManager, OAuthTransientError } from '../src/kernel/oauth-providers.js';
import { ModelRouter } from '../src/kernel/router.js';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import {
  clearExternalServiceConfigCache,
  synthesizeSpeechDirect,
  synthesizeSpeechFromConfig,
  transcribeAudioDirect,
} from '../src/server/external-services.js';
import { VoiceGateway } from '../src/server/voice.js';
import {
  fetchWithTransientRetry,
  isTransientNetworkError,
  retryTransientAsync,
} from '../src/util/fetch-retry.js';
import { encryptVaultSecret } from '../src/util/vault-crypto.js';

function makeTlsDisconnectError(): Error {
  const err = new TypeError('fetch failed') as Error & { cause?: { code?: string; message?: string } };
  err.cause = {
    code: 'ECONNRESET',
    message: 'Client network socket disconnected before secure TLS connection was established',
  };
  return err;
}

describe('fetch-retry utility', () => {
  it('detects transient TLS/socket errors and excludes AbortError/TimeoutError', () => {
    expect(isTransientNetworkError(makeTlsDisconnectError())).toBe(true);
    expect(isTransientNetworkError({ code: 'ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE' })).toBe(true);
    const abortErr = new Error('The operation was aborted');
    abortErr.name = 'AbortError';
    expect(isTransientNetworkError(abortErr)).toBe(false);
    const timeoutErr = new Error('Timeout');
    timeoutErr.name = 'TimeoutError';
    expect(isTransientNetworkError(timeoutErr)).toBe(false);
  });

  it('retries TLS failures and HTTP 503 when retryOn5xx=true', async () => {
    let calls = 0;
    const fakeFetch: FetchLike = async () => {
      calls += 1;
      if (calls === 1) throw makeTlsDisconnectError();
      if (calls === 2) return new Response('unavailable', { status: 503 });
      return new Response('ok', { status: 200 });
    };
    const resp = await fetchWithTransientRetry(
      fakeFetch,
      'https://example.test/data',
      { method: 'GET' },
      { delaysMs: [5, 5], retryOn5xx: true },
    );
    expect(resp.status).toBe(200);
    expect(calls).toBe(3);
  });

  it('rebuilds payload inside retryTransientAsync without retrying AbortError', async () => {
    let attempts = 0;
    const out = await retryTransientAsync(
      async () => {
        attempts += 1;
        if (attempts === 1) throw makeTlsDisconnectError();
        return `attempt-${attempts}`;
      },
      { delaysMs: [5] },
    );
    expect(out).toBe('attempt-2');
    expect(attempts).toBe(2);

    const ac = new AbortController();
    ac.abort();
    let abortedAttempts = 0;
    await expect(
      retryTransientAsync(
        async () => {
          abortedAttempts += 1;
          throw makeTlsDisconnectError();
        },
        { delaysMs: [5], signal: ac.signal },
      ),
    ).rejects.toThrow(/fetch failed/i);
    expect(abortedAttempts).toBe(1);
  });
});

describe('Host hardening, voice adapters, and Bot tool parity', () => {
  let tmpDir: string;
  let server: HostServer;
  let adminUserId: string;

  beforeEach(async () => {
    clearExternalServiceConfigCache();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-hardening-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    const setup = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    adminUserId = setup.id;
    await server.start(false);
  });

  afterEach(async () => {
    clearExternalServiceConfigCache();
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function seedExpiredOAuthAccount(id: string) {
    const now = Date.now();
    const enc = (val: string) => JSON.stringify(encryptVaultSecret(tmpDir, val));
    server.db.db
      .prepare(
        `INSERT INTO model_oauth_accounts (
          id, oauth_provider_id, provider_id, account_label, auth_mode,
          access_token_enc, refresh_token_enc, client_id, token_url,
          scopes_json, expires_at_ms, status, is_active, created_at_ms, updated_at_ms
        ) VALUES (?, 'openai-codex', 'prov-oauth-test', 'test@example.com', 'pkce', ?, ?, 'client-1', 'https://auth.example.test/oauth/token', '[]', ?, 'connected', 1, ?, ?)`,
      )
      .run(id, enc('old-access'), enc('refresh-tok'), now - 60_000, now, now);
  }

  it('OAuth refresh retries transient TLS failures and preserves connected status on persistent network errors', async () => {
    seedExpiredOAuthAccount('acct-retry-ok');
    let calls1 = 0;
    const mgr1 = new ModelOAuthManager(server.db, async () => {
      calls1 += 1;
      if (calls1 === 1) throw makeTlsDisconnectError();
      return new Response(JSON.stringify({ access_token: 'fresh-tok', expires_in: 3600 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const tok = await mgr1.resolveAccessToken('acct-retry-ok');
    expect(tok).toBe('fresh-tok');
    expect(calls1).toBe(2);

    seedExpiredOAuthAccount('acct-net-fail');
    const mgr2 = new ModelOAuthManager(server.db, async () => {
      throw makeTlsDisconnectError();
    });
    await expect(mgr2.resolveAccessToken('acct-net-fail')).rejects.toBeInstanceOf(OAuthTransientError);
    const rawNetFailRow = server.db.db
      .prepare('SELECT status, last_error FROM model_oauth_accounts WHERE id = ?')
      .get('acct-net-fail') as { status: string; last_error: string | null };
    expect(rawNetFailRow.status).toBe('connected');
    expect(rawNetFailRow.last_error).toBeNull();

    // Verify definitive 400 invalid_grant DOES mark account expired
    seedExpiredOAuthAccount('acct-auth-fail');
    const mgr3 = new ModelOAuthManager(server.db, async () => {
      return new Response(JSON.stringify({ error: 'invalid_grant' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    await expect(mgr3.resolveAccessToken('acct-auth-fail')).rejects.toThrow(/400/);
    const rawAuthFailRow = server.db.db
      .prepare('SELECT status, last_error FROM model_oauth_accounts WHERE id = ?')
      .get('acct-auth-fail') as { status: string; last_error: string | null };
    expect(rawAuthFailRow.status).toBe('expired');
    expect(rawAuthFailRow.last_error).toContain('400');
  });

  it('ModelRouter surfaces transient OAuth refresh error as retryable status=null ProviderError', async () => {
    seedExpiredOAuthAccount('acct-router-transient');
    const mgr = new ModelOAuthManager(server.db, async () => {
      throw makeTlsDisconnectError();
    });
    const router = new ModelRouter(server.db, { forceDemo: false });
    router.setOAuthManager(mgr);
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [
          {
            id: 'prov-oauth-test',
            name: 'OAuth Test',
            apiFormat: 'openai',
            baseUrl: 'https://api.example.test/v1',
            authType: 'oauth',
            oauthProviderId: 'openai-codex',
            oauthAccountId: 'acct-router-transient',
          },
        ],
        profiles: [
          {
            id: 'prof-oauth-test',
            providerId: 'prov-oauth-test',
            model: 'gpt-5',
            displayName: 'GPT-5',
          },
        ],
        defaultRoute: { profileId: 'prof-oauth-test', effort: 'default', fallbacks: [] },
        scenarioRoutes: {},
      },
      'ok',
      null,
    );

    const stream = router.streamWithFallback('main', {
      messages: [{ role: 'user', content: 'hi' }],
    });
    await expect(async () => {
      for await (const _ev of stream) {
        // drain
      }
    }).rejects.toMatchObject({ status: null, retryable: true });
  });

  it('decouples synthesizeSpeechFromConfig from realtimeVoice enabled=false', async () => {
    const fakeMp3 = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x03]), Buffer.alloc(1024, 0x11)]);
    fs.writeFileSync(
      path.join(tmpDir, 'voice.json'),
      JSON.stringify({
        enabled: false,
        tts: {
          provider: 'openai',
          endpoint: 'https://tts.example.test/v1/audio/speech',
          apiKey: 'sk-test',
          model: 'tts-1',
          voice: 'alloy',
        },
      }),
    );
    clearExternalServiceConfigCache();
    const res = await synthesizeSpeechFromConfig(tmpDir, {
      text: '你好',
      fetchImpl: async () => new Response(fakeMp3, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } }),
    });
    expect(res).not.toBeNull();
    expect(res?.contentType).toBe('audio/mpeg');
    expect(res?.isFallback).toBe(false);
  });

  it('supports ElevenLabs TTS adapter and retries audio URL download', async () => {
    const fakeMp3 = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x03]), Buffer.alloc(512, 0x22)]);
    const seen: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    const res = await synthesizeSpeechDirect(
      {
        tts: {
          provider: 'elevenlabs',
          endpoint: 'https://api.elevenlabs.io/v1/text-to-speech',
          apiKey: 'el-key-123',
          model: 'eleven_multilingual_v2',
          voice: 'voice-abc-99',
        },
      },
      {
        text: 'Hello ElevenLabs',
        speed: 1.1,
        fetchImpl: async (url, init) => {
          seen.push({
            url: String(url),
            headers: new Headers(init?.headers),
            body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
          });
          return new Response(fakeMp3, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
        },
      },
    );
    expect(res.ok).toBe(true);
    expect(seen[0]!.url).toBe('https://api.elevenlabs.io/v1/text-to-speech/voice-abc-99');
    expect(seen[0]!.headers.get('xi-api-key')).toBe('el-key-123');
    expect(seen[0]!.body.model_id).toBe('eleven_multilingual_v2');

    // Audio URL download retry
    let dlCalls = 0;
    const dlRes = await synthesizeSpeechDirect(
      {
        tts: {
          provider: 'openai',
          endpoint: 'https://tts.example.test/v1/audio/speech',
          apiKey: 'sk-1',
        },
      },
      {
        text: 'Download retry test',
        fetchImpl: async (url) => {
          if (String(url).includes('/audio/speech')) {
            return new Response(JSON.stringify({ url: 'https://cdn.example.test/out.mp3' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          dlCalls += 1;
          if (dlCalls === 1) throw makeTlsDisconnectError();
          return new Response(fakeMp3, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
        },
      },
    );
    expect(dlRes.ok).toBe(true);
    expect(dlCalls).toBe(2);
  });

  it('supports Deepgram STT, Fish ASR, and OpenAI multipart retry rebuilding FormData', async () => {
    // Deepgram
    let dgUrl = '';
    let dgAuth = '';
    const dgRes = await transcribeAudioDirect(
      {
        provider: 'deepgram',
        endpoint: 'https://api.deepgram.com/v1/listen',
        apiKey: 'dg-secret',
        model: 'nova-2',
      },
      {
        audio: Buffer.from('FAKEAUDIO'),
        mimeType: 'audio/wav',
        fetchImpl: async (url, init) => {
          dgUrl = String(url);
          dgAuth = new Headers(init?.headers).get('authorization') ?? '';
          return new Response(
            JSON.stringify({
              results: {
                channels: [{ detected_language: 'zh', alternatives: [{ transcript: '你好世界' }] }],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      },
    );
    expect(dgRes).toMatchObject({ ok: true, text: '你好世界', language: 'zh', provider: 'deepgram' });
    expect(dgAuth).toBe('Token dg-secret');
    expect(dgUrl).toContain('model=nova-2');
    expect(dgUrl).toContain('detect_language=true');

    // Fish ASR
    let fishHasAudioField = false;
    const fishRes = await transcribeAudioDirect(
      {
        provider: 'fish',
        endpoint: 'https://api.fish.audio/v1/asr',
        apiKey: 'fish-key',
      },
      {
        audio: Buffer.from('FISHWAVE'),
        mimeType: 'audio/wav',
        fetchImpl: async (_url, init) => {
          const fd = init?.body as FormData;
          fishHasAudioField = fd instanceof FormData && fd.has('audio');
          return new Response(JSON.stringify({ text: '鱼声识别' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      },
    );
    expect(fishRes).toMatchObject({ ok: true, text: '鱼声识别', provider: 'fish' });
    expect(fishHasAudioField).toBe(true);

    // OpenAI multipart retry creates a fresh FormData instance per attempt
    const seenForms: FormData[] = [];
    const oaiRes = await transcribeAudioDirect(
      {
        provider: 'openai',
        endpoint: 'https://api.openai.com/v1/audio/transcriptions',
        apiKey: 'sk-oai',
        model: 'whisper-1',
      },
      {
        audio: Buffer.from('OPENAIWAVE'),
        mimeType: 'audio/wav',
        fetchImpl: async (_url, init) => {
          if (init?.body instanceof FormData) seenForms.push(init.body);
          if (seenForms.length === 1) throw makeTlsDisconnectError();
          return new Response(JSON.stringify({ text: '重试成功' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      },
    );
    expect(oaiRes).toMatchObject({ ok: true, text: '重试成功', provider: 'openai' });
    expect(seenForms.length).toBe(2);
    expect(seenForms[0]).not.toBe(seenForms[1]);
  });

  it('omits duplicate err-* send-message on turn error, skips legacy err-* in history, and remembers voice-note transcripts', () => {
    server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'err-legacy-123',
      streaming: false,
      message: { type: 'text', content: 'Turn error: legacy boom' },
      timestampMs: Date.now() - 2000,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'voice-memo-123',
      streaming: false,
      voice_memo: true,
      message: {
        type: 'voice',
        voice_memo: true,
        content: '',
        attachments: [
          {
            kind: 'audio',
            path: '/tmp/v.mp3',
            fileName: 'v.mp3',
            mimeType: 'audio/mpeg',
            transcript: '明天下午三点开会',
          },
        ],
      },
      timestampMs: Date.now() - 1000,
    });

    const speaker = server.db.getAgentRecord('main')!;
    const buildHistory = (server.kernel as unknown as {
      buildChatHistory: (id: string, ag: typeof speaker, opts: Record<string, unknown>) => Array<{ role: string; content: unknown }>;
    }).buildChatHistory.bind(server.kernel);
    const msgs = buildHistory('main', speaker, { role: 'parent', userId: adminUserId });
    const serialized = JSON.stringify(msgs);
    expect(serialized).not.toContain('legacy boom');
    expect(serialized).toContain('[Voice note]: 明天下午三点开会');
  });

  it('turn failure emits turn-ended(error) without creating a duplicate err-* send-message bubble', async () => {
    const origRunBotLoop = (server.kernel as unknown as { runBotLoop: (...args: unknown[]) => Promise<unknown> }).runBotLoop;
    (server.kernel as unknown as { runBotLoop: (...args: unknown[]) => Promise<unknown> }).runBotLoop = async () => {
      throw new Error('simulated upstream failure');
    };
    try {
      await (server.kernel as unknown as {
        executeTurn: (agentId: string, userId: string, promptText: string) => Promise<void>;
      }).executeTurn('main', adminUserId, 'trigger fail');
      const tail = server.db.getTranscriptTail('main', undefined, 20).entries;
      const errBubbles = tail.filter((e) => e.kind === 'send-message' && typeof e.id === 'string' && e.id.startsWith('err-'));
      expect(errBubbles).toHaveLength(0);
      const ended = tail.find((e) => e.kind === 'turn-ended' && (e as { status?: string }).status === 'error') as { error?: string } | undefined;
      expect(ended?.error).toContain('simulated upstream failure');
    } finally {
      (server.kernel as unknown as { runBotLoop: (...args: unknown[]) => Promise<unknown> }).runBotLoop = origRunBotLoop;
    }
  });

  it('supports UpdateProfile voice settings, SendVoiceNote inheriting speed, replyTo, and ListAttachments filtering', async () => {
    // 1. UpdateProfile voice fields
    const up = await server.kernel.tools.execute('main', adminUserId, 'UpdateProfile', {
      voiceId: 'my-voice-99',
      voiceSpeed: 1.35,
      voiceLanguage: 'zh-CN',
    });
    expect(up.isError).toBeFalsy();
    const updated = server.db.getAgentRecord('main')!;
    expect(updated.voice).toMatchObject({ id: 'my-voice-99', voiceId: 'my-voice-99', speed: 1.35, language: 'zh-CN' });

    // 2. SendVoiceNote inherits bot speed
    const fakeMp3 = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x03]), Buffer.alloc(1024, 0x33)]);
    fs.writeFileSync(
      path.join(tmpDir, 'voice.json'),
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
    clearExternalServiceConfigCache();
    let sentBody: Record<string, unknown> = {};
    const origFetch = (server.kernel.tools as unknown as { hooks: { fetchImpl?: FetchLike } }).hooks.fetchImpl;
    (server.kernel.tools as unknown as { hooks: { fetchImpl?: FetchLike } }).hooks.fetchImpl = async (_u, init) => {
      sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(fakeMp3, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
    };
    try {
      const vn = await server.kernel.tools.execute('main', adminUserId, 'SendVoiceNote', { text: '测试语速继承' });
      expect(vn.isError).toBeFalsy();
      await server.kernel.tools.waitForVoiceSynthesis('main', (vn.output as { entryId?: string }).entryId);
      expect(sentBody.speed).toBe(1.35);
      expect(sentBody.voice).toBe('my-voice-99');
      expect((vn.output as { note?: string }).note).toContain('End the turn silently');
    } finally {
      (server.kernel.tools as unknown as { hooks: { fetchImpl?: FetchLike } }).hooks.fetchImpl = origFetch;
    }

    // 3. SendToUser replyTo
    const sendRes = await server.kernel.tools.execute('main', adminUserId, 'SendToUser', {
      content: '引用回复测试',
      replyTo: 'msg-target-42',
    });
    expect(sendRes.isError).toBeFalsy();
    const sentEntryId = (sendRes.output as { entryId: string }).entryId;
    const sentEntry = server.db.getTranscriptEntry('main', sentEntryId) as { replyTo?: string } | null;
    expect(sentEntry?.replyTo).toBe('msg-target-42');

    // 4. ListAttachments filtering
    const listAll = await server.kernel.tools.execute('main', adminUserId, 'ListAttachments', { limit: 10 });
    expect(listAll.isError).toBeFalsy();
    const audioOnly = await server.kernel.tools.execute('main', adminUserId, 'ListAttachments', { kind: 'audio' });
    expect((audioOnly.output as { attachments: Array<{ kind: string }> }).attachments.length).toBeGreaterThanOrEqual(1);
    expect((audioOnly.output as { attachments: Array<{ kind: string }> }).attachments.every((a) => a.kind === 'audio')).toBe(true);
    const imgOnly = await server.kernel.tools.execute('main', adminUserId, 'ListAttachments', { kind: 'image' });
    expect((imgOnly.output as { attachments: unknown[] }).attachments).toHaveLength(0);
  });

  it('VoiceGateway preserves user turn and partial [interrupted] assistant turn on barge-in', async () => {
    const gateway = new VoiceGateway(server.db, server.bus, {
      isDemoLlmMode: () => false,
      streamVoiceTurn: async (_aid, _uid, _txt, onDelta, signal) => {
        onDelta('这是前半截回答');
        // Wait briefly until aborted by barge-in
        await new Promise<void>((resolve) => {
          signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return { text: '这是前半截回答', ok: true };
      },
    } as never);

    const callTurns: Array<{ speaker: 'user' | 'assistant'; text: string; timestampMs: number; hasCachedAudio: boolean }> = [];
    let capturedResp: { respId: string; outItemId: string; cancelled: boolean; completed: boolean; abortController: AbortController } | null = null;
    const proc = (gateway as unknown as {
      processVoiceTurn: (...args: unknown[]) => Promise<void>;
    }).processVoiceTurn.bind(gateway);

    const turnPromise = proc(
      { agentId: 'main', userId: adminUserId },
      { voice: { id: 'alloy', voiceId: 'alloy', speed: 1 } },
      () => {},
      'item-1',
      '你好，给我讲个故事',
      null,
      callTurns,
      (next: typeof capturedResp) => {
        capturedResp = next;
      },
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(capturedResp).not.toBeNull();
    capturedResp!.cancelled = true;
    capturedResp!.abortController.abort();
    await turnPromise;

    expect(callTurns).toHaveLength(2);
    expect(callTurns[0]?.speaker).toBe('user');
    expect(callTurns[0]?.text).toBe('你好，给我讲个故事');
    expect(callTurns[1]?.speaker).toBe('assistant');
    expect(callTurns[1]?.text).toContain('这是前半截回答');
    expect(callTurns[1]?.text).toContain('[interrupted]');
    gateway.closeAll();
  });

  it('retries transient HTTP 504 on single/last TTS config candidate without delaying primary-to-fallback failover', async () => {
    const { synthesizeSpeechFromConfigWithResult } = await import('../src/server/external-services.js');
    const dirSingle = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-tts-504-single-'));
    const dirPair = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-tts-504-pair-'));
    try {
      fs.writeFileSync(
        path.join(dirSingle, 'voice.json'),
        JSON.stringify({
          enabled: true,
          tts: { enabled: true, provider: 'openai', endpoint: 'https://tts.example.test/v1/audio/speech', apiKey: 'k', model: 'tts-1' },
        }),
      );
      let singleCalls = 0;
      const okAudio = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64, 0x55)]);
      const singleFetch: FetchLike = async () => {
        singleCalls += 1;
        if (singleCalls === 1) return new Response('<html>504 Gateway Timeout</html>', { status: 504, headers: { 'content-type': 'text/html' } });
        return new Response(okAudio, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
      };
      const resSingle = await synthesizeSpeechFromConfigWithResult(dirSingle, { text: 'hello', fetchImpl: singleFetch });
      expect(resSingle.ok).toBe(true);
      expect(singleCalls).toBe(2);

      fs.writeFileSync(
        path.join(dirPair, 'voice.json'),
        JSON.stringify({
          enabled: true,
          tts: { enabled: true, provider: 'openai', endpoint: 'https://primary.example.test/v1/audio/speech', apiKey: 'k', model: 'tts-1' },
          ttsFallbacks: [{ enabled: true, provider: 'openai', endpoint: 'https://backup.example.test/v1/audio/speech', apiKey: 'k', model: 'tts-1' }],
        }),
      );
      const hitUrls: string[] = [];
      const pairFetch: FetchLike = async (url) => {
        hitUrls.push(String(url));
        if (String(url).includes('primary')) {
          return new Response('503', { status: 503 });
        }
        return new Response(okAudio, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
      };
      const resPair = await synthesizeSpeechFromConfigWithResult(dirPair, { text: 'hello', fetchImpl: pairFetch });
      expect(resPair.ok).toBe(true);
      expect(hitUrls).toEqual([
        'https://primary.example.test/v1/audio/speech',
        'https://backup.example.test/v1/audio/speech',
      ]);
    } finally {
      fs.rmSync(dirSingle, { recursive: true, force: true });
      fs.rmSync(dirPair, { recursive: true, force: true });
    }
  });
});
