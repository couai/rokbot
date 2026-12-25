import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PromptAssembler } from '../src/kernel/prompt-assembler.js';
import { ModelRouter } from '../src/kernel/router.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { clearExternalServiceConfigCache, synthesizeSpeechDirect } from '../src/server/external-services.js';

function makeSseTextResponse(text: string): Response {
  const payload =
    `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }] })}\n\n` +
    'data: [DONE]\n\n';
  return new Response(payload, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function makeTlsDisconnectError(): TypeError {
  const err = new TypeError('fetch failed');
  (err as unknown as { cause: Error }).cause = new Error(
    'Client network socket disconnected before secure TLS connection was established',
  );
  return err;
}

describe('Transient TLS/network retry & ReactToMessage tool', () => {
  let tmpDir: string;
  let server: HostServer;
  let adminUserId: string;

  beforeEach(async () => {
    clearExternalServiceConfigCache();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-react-retry-'));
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

  it('recovers from transient TLS socket disconnects on a single-candidate route and succeeds on attempt 3', async () => {
    let calls = 0;
    const router = new ModelRouter(server.db, {
      forceDemo: false,
      transientRetryDelaysMs: [10, 10],
      fetchImpl: (async () => {
        calls += 1;
        if (calls <= 2) throw makeTlsDisconnectError();
        return makeSseTextResponse('recovered');
      }) as typeof fetch,
    });
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p1', name: 'P1', apiFormat: 'openai', baseUrl: 'https://llm.example.test/v1', apiKey: 'sk-1' }],
        profiles: [{ id: 'm1', name: 'M1', providerId: 'p1', model: 'gpt-test' }],
        defaultRoute: { profileId: 'm1', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
    router.reloadFromDb();

    let text = '';
    for await (const { event } of router.streamWithFallback('main', { messages: [{ role: 'user', content: 'hi' }] })) {
      if (event.type === 'text') text += event.delta;
    }
    expect(calls).toBe(3);
    expect(text).toBe('recovered');
  });

  it('fails cleanly after exhausting retries when every attempt fails with TLS disconnect', async () => {
    let calls = 0;
    const router = new ModelRouter(server.db, {
      forceDemo: false,
      transientRetryDelaysMs: [5, 5],
      fetchImpl: (async () => {
        calls += 1;
        throw makeTlsDisconnectError();
      }) as typeof fetch,
    });
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p1', name: 'P1', apiFormat: 'openai', baseUrl: 'https://llm.example.test/v1', apiKey: 'sk-1' }],
        profiles: [{ id: 'm1', name: 'M1', providerId: 'p1', model: 'gpt-test' }],
        defaultRoute: { profileId: 'm1', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
    router.reloadFromDb();

    await expect(async () => {
      for await (const _chunk of router.streamWithFallback('main', { messages: [{ role: 'user', content: 'hi' }] })) {
        // consume
      }
    }).rejects.toThrow(/TLS connection/i);
    expect(calls).toBe(3);
  });

  it('retries transient HTTP 503 once on a single-candidate route and succeeds', async () => {
    let calls = 0;
    const router = new ModelRouter(server.db, {
      forceDemo: false,
      transientRetryDelaysMs: [5, 5],
      fetchImpl: (async () => {
        calls += 1;
        if (calls === 1) {
          return new Response(JSON.stringify({ error: { message: 'temporarily unavailable' } }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        }
        return makeSseTextResponse('ok-after-503');
      }) as typeof fetch,
    });
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p1', name: 'P1', apiFormat: 'openai', baseUrl: 'https://llm.example.test/v1', apiKey: 'sk-1' }],
        profiles: [{ id: 'm1', name: 'M1', providerId: 'p1', model: 'gpt-test' }],
        defaultRoute: { profileId: 'm1', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
    router.reloadFromDb();

    let text = '';
    for await (const { event } of router.streamWithFallback('main', { messages: [{ role: 'user', content: 'hi' }] })) {
      if (event.type === 'text') text += event.delta;
    }
    expect(calls).toBe(2);
    expect(text).toBe('ok-after-503');
  });

  it('aborts promptly during transient retry backoff without hanging', async () => {
    const ac = new AbortController();
    const router = new ModelRouter(server.db, {
      forceDemo: false,
      transientRetryDelaysMs: [5_000, 5_000],
      fetchImpl: (async () => {
        setTimeout(() => ac.abort(), 20);
        throw makeTlsDisconnectError();
      }) as typeof fetch,
    });
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p1', name: 'P1', apiFormat: 'openai', baseUrl: 'https://llm.example.test/v1', apiKey: 'sk-1' }],
        profiles: [{ id: 'm1', name: 'M1', providerId: 'p1', model: 'gpt-test' }],
        defaultRoute: { profileId: 'm1', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
    router.reloadFromDb();

    const start = Date.now();
    await expect(async () => {
      for await (const _chunk of router.streamWithFallback('main', {
        messages: [{ role: 'user', content: 'hi' }],
        signal: ac.signal,
      })) {
        // consume
      }
    }).rejects.toThrow();
    expect(Date.now() - start).toBeLessThan(1_000);
  });

  it('synthesizeSpeechDirect retries once after a transient TLS socket error', async () => {
    let calls = 0;
    const mp3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xaa, 0xbb]);
    const res = await synthesizeSpeechDirect(
      { enabled: true, tts: { endpoint: 'https://tts.example.test/v1/audio/speech', apiKey: 'k', model: 'tts-1', voice: 'alloy' } },
      {
        text: '测试一下',
        fetchImpl: (async () => {
          calls += 1;
          if (calls === 1) throw makeTlsDisconnectError();
          return new Response(mp3, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
        }) as typeof fetch,
      },
    );
    expect(res.ok).toBe(true);
    expect(calls).toBe(2);
  });

  it('ReactToMessage is exposed, reacts to latest user message, preserves user reactions, and publishes transcript update', async () => {
    const toolNames = server.kernel.tools.getToolsForAgent('main').map((t) => t.name);
    expect(toolNames).toContain('ReactToMessage');

    const agent = server.db.getAgentRecord('main')!;
    const assembled = new PromptAssembler(server.db).assemble({
      speaker: agent,
      conversation: agent,
      userId: adminUserId,
      role: 'parent',
    });
    expect(assembled.prompt).toContain('ReactToMessage');

    const userEntry = server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'msg-u1',
      role: 'user',
      content: '行吧，给我点个赞',
      reactions: { '👍': [adminUserId] },
      timestampMs: Date.now(),
    });
    expect(userEntry.id).toBe('msg-u1');

    const events: Array<{ event: string; payload: Record<string, unknown> }> = [];
    const origPublish = server.bus.publish.bind(server.bus);
    server.bus.publish = ((event: string, payload: unknown, opts?: unknown) => {
      events.push({ event, payload: payload as Record<string, unknown> });
      return origPublish(event as never, payload as never, opts as never);
    }) as typeof server.bus.publish;

    // 1. Add reaction without entryId -> targets latest user message, keeps user reaction intact
    const addRes = await server.kernel.tools.execute('main', adminUserId, 'ReactToMessage', { emoji: '👍' });
    expect(addRes.isError).toBeFalsy();
    expect((addRes.output as { entryId: string; reacted: boolean; reactions: Record<string, string[]> }).entryId).toBe('msg-u1');
    expect((addRes.output as { reactions: Record<string, string[]> }).reactions['👍']).toEqual([adminUserId, 'agent:main']);
    expect(events.some((e) => e.event === 'transcript' && e.payload.type === 'updated')).toBe(true);

    // 2. Toggle removes only bot's reaction
    const toggleOff = await server.kernel.tools.execute('main', adminUserId, 'ReactToMessage', {
      emoji: '👍',
      entryId: 'msg-u1',
      action: 'toggle',
    });
    expect((toggleOff.output as { reacted: boolean; reactions: Record<string, string[]> }).reacted).toBe(false);
    expect((toggleOff.output as { reactions: Record<string, string[]> }).reactions['👍']).toEqual([adminUserId]);

    // 3. Remove explicitly keeps user's reaction
    await server.kernel.tools.execute('main', adminUserId, 'ReactToMessage', { emoji: '👍', entryId: 'msg-u1', action: 'add' });
    const remRes = await server.kernel.tools.execute('main', adminUserId, 'ReactToMessage', {
      emoji: '👍',
      entryId: 'msg-u1',
      action: 'remove',
    });
    expect((remRes.output as { reacted: boolean; reactions: Record<string, string[]> }).reacted).toBe(false);
    expect((remRes.output as { reactions: Record<string, string[]> }).reactions['👍']).toEqual([adminUserId]);
  });
});
