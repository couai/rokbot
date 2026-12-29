import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProactiveEngine } from '../src/kernel/proactive.js';
import type { ChatMessage, FetchLike } from '../src/kernel/providers/types.js';
import { ModelRouter } from '../src/kernel/router.js';
import { HostDatabase, type AgentRecord } from '../src/storage/db.js';

const tmpDirs: string[] = [];
const dbs: HostDatabase[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeAgent(
  db: HostDatabase,
  opts: { id: string; ownerUserId: string; name: string },
): AgentRecord {
  const now = Date.now();
  db.db
    .prepare(
      `INSERT OR IGNORE INTO users (id, username, display_name, password_hash, role, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, 'hash', 'admin', ?, ?)`,
    )
    .run(opts.ownerUserId, opts.ownerUserId, opts.ownerUserId, now, now);
  db.insertAgent({
    id: opts.id,
    ownerUserId: opts.ownerUserId,
    name: opts.name,
    title: opts.name,
    description: '',
    instructions: '',
    role: 'assistant',
    avatarPath: null,
    avatarVersion: 1,
    avatarShape: 'circle',
    avatarColor: 'blue',
    avatarStyle: 'orb',
    isActive: false,
    isRunning: false,
    isComposingMessage: false,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAtMs: now,
    lastActivityAtMs: now,
    awaitingUserResponse: null,
    activeProgress: null,
    notificationsEnabled: true,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: false,
    voice: {},
    createdAtMs: now,
    updatedAtMs: now,
  });
  return db.getAgentRecord(opts.id)!;
}

function makeOpenAiSseResponse(text: string): Response {
  const payload =
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
    'data: [DONE]\n\n';
  return new Response(payload, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const db of dbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('ModelRouter adaptiveRouting persistence, failover pin stability, and text-only image stripping', () => {
  it('preserves adaptiveRouting in getPublicResponse across Admin UI reload and subsequent saves', () => {
    const db = new HostDatabase(makeTempDir('rokbot-ar-public-'));
    dbs.push(db);
    const router = new ModelRouter(db, { forceDemo: false });

    const adaptiveRouting = {
      enabled: true,
      classifierModel: 'gemini-decision-1',
      classifierProviderId: 'p-main',
      tiers: {
        simple: { profileId: 'prof-fast', effort: 'low' as const },
        complex: { profileId: 'prof-strong', effort: 'high' as const },
      },
    };

    const updated = router.updateConfig({
      version: 1,
      providers: [
        {
          id: 'p-main',
          name: 'Main',
          apiFormat: 'openai',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-test-secret',
        },
      ],
      profiles: [
        { id: 'prof-fast', name: 'Fast', providerId: 'p-main', model: 'gpt-4o-mini' },
        { id: 'prof-strong', name: 'Strong', providerId: 'p-main', model: 'gpt-4o' },
      ],
      defaultRoute: { profileId: 'prof-fast', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
      adaptiveRouting,
    });

    expect(updated.config.adaptiveRouting).toEqual(adaptiveRouting);

    const reloaded = router.getPublicResponse(true);
    expect(reloaded.config.adaptiveRouting).toEqual(adaptiveRouting);

    // Simulate Admin UI editing an unrelated route field and saving the loaded public config back.
    const resaved = router.updateConfig({
      ...reloaded.config,
      defaultRoute: { profileId: 'prof-strong', effort: 'low', fallbacks: [] },
    });
    expect(resaved.config.adaptiveRouting).toEqual(adaptiveRouting);

    // Explicitly clearing adaptiveRouting removes it from public output.
    const cleared = router.updateConfig({
      ...resaved.config,
      adaptiveRouting: null,
    });
    expect(cleared.config.adaptiveRouting).toBeUndefined();
  });

  it('keeps failover route pin active across multiple turns after primary cooldown expires', async () => {
    const db = new HostDatabase(makeTempDir('rokbot-pin-stability-'));
    dbs.push(db);

    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    db.saveModelConfig({
      version: 1,
      providers: [
        {
          id: 'p-primary',
          name: 'Primary',
          apiFormat: 'openai',
          baseUrl: 'https://primary.example/v1',
          apiKey: 'k-primary',
        },
        {
          id: 'p-fallback',
          name: 'Fallback',
          apiFormat: 'openai',
          baseUrl: 'https://fallback.example/v1',
          apiKey: 'k-fallback',
        },
      ],
      profiles: [
        { id: 'prof-primary', name: 'Primary', providerId: 'p-primary', model: 'gpt-4o' },
        { id: 'prof-fallback', name: 'Fallback', providerId: 'p-fallback', model: 'gpt-4o-mini' },
      ],
      defaultRoute: {
        profileId: 'prof-primary',
        effort: 'default',
        fallbacks: [{ profileId: 'prof-fallback', effort: 'default' }],
      },
      botRoutes: {},
      scenarioRoutes: {},
    });

    let primaryShouldFail = true;
    const hitHosts: string[] = [];
    const mockFetch: FetchLike = async (url) => {
      const host = new URL(url).hostname;
      hitHosts.push(host);
      if (host === 'primary.example' && primaryShouldFail) {
        return new Response(JSON.stringify({ error: { message: 'overloaded' } }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return makeOpenAiSseResponse(`from-${host}`);
    };

    const router = new ModelRouter(db, {
      forceDemo: false,
      fetchImpl: mockFetch,
      transientRetryDelaysMs: [0],
    });

    const runTurn = async (prompt: string) => {
      let chosenProfile = '';
      for await (const { candidate } of router.streamWithFallback('main', {
        messages: [{ role: 'user', content: prompt }],
      })) {
        chosenProfile = candidate.profileId;
      }
      return chosenProfile;
    };

    // Turn 1: primary fails (503 -> 15s cooldown), fallback succeeds and gets pinned for 5 minutes.
    expect(await runTurn('turn-1')).toBe('prof-fallback');
    expect(hitHosts).toEqual(['primary.example', 'fallback.example']);

    // Primary recovers and its 15s cooldown expires; failover pin (5 min) must still hold.
    primaryShouldFail = false;
    hitHosts.length = 0;
    now += 20_000;

    // Turn 2: stays on fallback without probing primary.
    expect(await runTurn('turn-2')).toBe('prof-fallback');
    expect(hitHosts).toEqual(['fallback.example']);

    // Turn 3: pin must NOT self-invalidate after turn 2's success.
    hitHosts.length = 0;
    now += 20_000;
    expect(await runTurn('turn-3')).toBe('prof-fallback');
    expect(hitHosts).toEqual(['fallback.example']);

    // Turn 4: after the 5-minute failover pin expires, traffic cleanly returns to primary.
    hitHosts.length = 0;
    now += 6 * 60_000;
    expect(await runTurn('turn-4')).toBe('prof-primary');
    expect(hitHosts).toEqual(['primary.example']);
  });

  it('strips images when failing over from a vision primary to a text-only fallback', async () => {
    const db = new HostDatabase(makeTempDir('rokbot-vision-fallback-'));
    dbs.push(db);

    db.saveModelConfig({
      version: 1,
      providers: [
        {
          id: 'p-vision',
          name: 'Vision',
          apiFormat: 'openai',
          baseUrl: 'https://vision.example/v1',
          apiKey: 'k-vision',
        },
        {
          id: 'p-text',
          name: 'TextOnly',
          apiFormat: 'openai',
          baseUrl: 'https://text.example/v1',
          apiKey: 'k-text',
        },
      ],
      profiles: [
        { id: 'prof-vision', name: 'Vision', providerId: 'p-vision', model: 'gpt-4o' },
        { id: 'prof-text', name: 'TextOnly', providerId: 'p-text', model: 'deepseek-chat' },
      ],
      defaultRoute: {
        profileId: 'prof-vision',
        effort: 'default',
        fallbacks: [{ profileId: 'prof-text', effort: 'default' }],
      },
      botRoutes: {},
      scenarioRoutes: {},
    });

    const seenPayloads: Array<{ host: string; messages: Array<{ role: string; content: unknown }> }> = [];
    const mockFetch: FetchLike = async (url, init) => {
      const host = new URL(url).hostname;
      const body = JSON.parse(String(init.body ?? '{}')) as {
        messages: Array<{ role: string; content: unknown }>;
      };
      seenPayloads.push({ host, messages: body.messages });

      if (host === 'vision.example') {
        return new Response(JSON.stringify({ error: { message: 'service unavailable' } }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const hasImagePart = body.messages.some(
        (m) =>
          Array.isArray(m.content) &&
          m.content.some((part) => typeof part === 'object' && part !== null && (part as { type?: string }).type === 'image_url'),
      );
      if (hasImagePart) {
        return new Response(JSON.stringify({ error: { message: 'image_url is not supported by text-only model' } }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return makeOpenAiSseResponse('text fallback succeeded');
    };

    const router = new ModelRouter(db, {
      forceDemo: false,
      fetchImpl: mockFetch,
      transientRetryDelaysMs: [0],
    });

    const candidates = router.resolveCandidates('main');
    expect(candidates[0]?.supportsVision).toBe(true);
    expect(candidates[0]?.visionCapability).toBe('supported');
    expect(candidates[1]?.supportsVision).toBe(false);
    expect(candidates[1]?.visionCapability).toBe('unsupported');

    const messagesWithImages: ChatMessage[] = [
      {
        role: 'user',
        content: 'Describe this screenshot',
        images: [{ mimeType: 'image/png', base64: 'AAAA' }],
      },
      {
        role: 'user',
        content: '',
        images: [{ mimeType: 'image/png', base64: 'BBBB' }],
      },
    ];

    // Path A: direct messages without selectMessagesForProvider
    let textOut = '';
    let chosenProfile = '';
    for await (const { event, candidate } of router.streamWithFallback('main', {
      messages: messagesWithImages,
    })) {
      chosenProfile = candidate.profileId;
      if (event.type === 'text') textOut += event.delta;
    }

    expect(chosenProfile).toBe('prof-text');
    expect(textOut).toBe('text fallback succeeded');
    expect(seenPayloads).toHaveLength(2);
    expect(seenPayloads[0]?.host).toBe('vision.example');
    expect(Array.isArray(seenPayloads[0]?.messages[0]?.content)).toBe(true);

    const textPayload = seenPayloads[1]!;
    expect(textPayload.host).toBe('text.example');
    expect(typeof textPayload.messages[0]?.content).toBe('string');
    expect(String(textPayload.messages[0]?.content)).toContain('Describe this screenshot');
    expect(String(textPayload.messages[0]?.content)).toMatch(/image omitted/i);
    expect(typeof textPayload.messages[1]?.content).toBe('string');
    expect(String(textPayload.messages[1]?.content)).toMatch(/image omitted/i);

    // Caller's original message objects remain unmutated
    expect(messagesWithImages[0]?.role === 'user' && messagesWithImages[0].images).toHaveLength(1);

    // Path B: planned messages via selectMessagesForProvider also strip images on text-only candidate
    seenPayloads.length = 0;
    let plannedOut = '';
    for await (const { event } of router.streamWithFallback(
      'main',
      { messages: [] },
      undefined,
      undefined,
      () => messagesWithImages,
    )) {
      if (event.type === 'text') plannedOut += event.delta;
    }
    expect(plannedOut).toBe('text fallback succeeded');
    expect(seenPayloads).toHaveLength(1);
    expect(seenPayloads[0]?.host).toBe('text.example');
    expect(typeof seenPayloads[0]?.messages[0]?.content).toBe('string');
    expect(messagesWithImages[0]?.role === 'user' && messagesWithImages[0].images).toHaveLength(1);
  });

  it('preserves user images for custom models with unknown vision capability', async () => {
    const db = new HostDatabase(makeTempDir('rokbot-vision-unknown-'));
    dbs.push(db);

    db.saveModelConfig({
      version: 1,
      providers: [
        {
          id: 'p-custom',
          name: 'CustomGateway',
          apiFormat: 'openai',
          baseUrl: 'https://custom.example/v1',
          apiKey: 'k-custom',
        },
      ],
      profiles: [
        { id: 'prof-custom', name: 'Custom', providerId: 'p-custom', model: 'acme-custom-mm-v1' },
      ],
      defaultRoute: { profileId: 'prof-custom', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
    });

    const seenMessages: Array<{ role: string; content: unknown }> = [];
    const mockFetch: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init.body ?? '{}')) as {
        messages: Array<{ role: string; content: unknown }>;
      };
      seenMessages.push(...body.messages);
      return makeOpenAiSseResponse('custom saw image');
    };

    const router = new ModelRouter(db, {
      forceDemo: false,
      fetchImpl: mockFetch,
    });

    const [cand] = router.resolveCandidates('main');
    expect(cand?.supportsVision).toBe(false);
    expect(cand?.visionCapability).toBe('unknown');

    let textOut = '';
    for await (const { event } of router.streamWithFallback('main', {
      messages: [
        {
          role: 'user',
          content: 'Inspect this custom image',
          images: [{ mimeType: 'image/png', base64: 'CCCC' }],
        },
      ],
    })) {
      if (event.type === 'text') textOut += event.delta;
    }

    expect(textOut).toBe('custom saw image');
    expect(Array.isArray(seenMessages[0]?.content)).toBe(true);
    const parts = seenMessages[0]?.content as Array<{ type?: string }>;
    expect(parts.some((p) => p.type === 'image_url')).toBe(true);
  });
});

describe('ProactiveEngine re-entrancy guard and SILENT history consistency', () => {
  it('prevents overlapping tick() calls from double-firing bots and recovers after completion', async () => {
    const db = new HostDatabase(makeTempDir('rokbot-proactive-reentrancy-'));
    dbs.push(db);
    makeAgent(db, { id: 'bot-a', ownerUserId: 'u1', name: 'Alpha' });
    makeAgent(db, { id: 'bot-b', ownerUserId: 'u1', name: 'Beta' });

    const t0 = 1_700_000_000_000;
    for (const id of ['bot-a', 'bot-b']) {
      db.db
        .prepare(
          `INSERT INTO proactive_configs (agent_id, enabled, cooldown_minutes, max_daily_messages, quiet_hours_mode, last_sent_at_ms, updated_at_ms)
           VALUES (?, 1, 60, 10, 'off', 0, ?)`,
        )
        .run(id, t0);
      db.appendTranscriptEntry(id, {
        kind: 'message',
        id: `u-${id}`,
        role: 'user',
        content: 'hello there',
        timestampMs: t0,
      });
    }

    const botAEntered = Promise.withResolvers<void>();
    const botARelease = Promise.withResolvers<void>();
    const fired: string[] = [];

    const engine = new ProactiveEngine(db);
    engine.setTriggerHandler(async (agentId) => {
      fired.push(agentId);
      if (agentId === 'bot-a' && fired.length === 1) {
        botAEntered.resolve();
        await botARelease.promise;
      }
    });

    const firstTick = engine.tick(t0 + 2 * 3_600_000);
    await botAEntered.promise;

    // Second tick fires while bot-a's full agent turn is still awaiting.
    const overlappingCount = await engine.tick(t0 + 2 * 3_600_000 + 60_000);
    expect(overlappingCount).toBe(0);
    expect(fired).toEqual(['bot-a']);

    botARelease.resolve();
    expect(await firstTick).toBe(2);
    expect(fired).toEqual(['bot-a', 'bot-b']);

    const hist = db.getJsonScope<Array<{ agentId: string; decision: string }>>('proactive_history:u1', []);
    expect(hist.filter((h) => h.decision === 'sent').map((h) => h.agentId)).toEqual(['bot-a', 'bot-b']);

    // After first tick settles, subsequent ticks run normally once cooldown elapses.
    const laterCount = await engine.tick(t0 + 20 * 3_600_000);
    expect(laterCount).toBe(2);
    expect(fired).toEqual(['bot-a', 'bot-b', 'bot-a', 'bot-b']);
  });

  it('retains SILENT decisionGate history entries when another bot for the same owner triggers in the same tick', async () => {
    const db = new HostDatabase(makeTempDir('rokbot-proactive-silent-hist-'));
    dbs.push(db);
    makeAgent(db, { id: 'bot-silent', ownerUserId: 'u2', name: 'SilentBot' });
    makeAgent(db, { id: 'bot-notify', ownerUserId: 'u2', name: 'NotifyBot' });

    const t0 = 1_700_000_000_000;
    for (const id of ['bot-silent', 'bot-notify']) {
      db.db
        .prepare(
          `INSERT INTO proactive_configs (agent_id, enabled, cooldown_minutes, max_daily_messages, quiet_hours_mode, last_sent_at_ms, updated_at_ms)
           VALUES (?, 1, 60, 10, 'off', 0, ?)`,
        )
        .run(id, t0);
      db.appendTranscriptEntry(id, {
        kind: 'message',
        id: `u-${id}`,
        role: 'user',
        content: 'check in later',
        timestampMs: t0,
      });
    }

    const fired: string[] = [];
    const engine = new ProactiveEngine(db);
    engine.setDecisionGate(async (ctx) => (ctx.agentId === 'bot-silent' ? 'SILENT' : 'NOTIFY'));
    engine.setTriggerHandler(async (agentId) => {
      fired.push(agentId);
    });

    expect(await engine.tick(t0 + 2 * 3_600_000)).toBe(1);
    expect(fired).toEqual(['bot-notify']);

    const hist = db.getJsonScope<Array<{ agentId: string; decision: string }>>('proactive_history:u2', []);
    expect(hist.some((h) => h.agentId === 'bot-silent' && h.decision === 'skipped_decision_gate')).toBe(true);
    expect(hist.some((h) => h.agentId === 'bot-notify' && h.decision === 'sent')).toBe(true);
  });
});
