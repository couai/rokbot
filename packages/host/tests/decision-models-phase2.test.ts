import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { decideSemanticLoopProgress } from '../src/kernel/engine/loop-detector.js';
import { decideMidTurnSteerIntent } from '../src/kernel/engine/turn-steer.js';
import { arbitrateUnmentionedGroupSpeakers } from '../src/kernel/group-orchestrator.js';
import { classifyModelModality } from '../src/kernel/model-catalog.js';
import { quickConnectPreset } from '../src/kernel/model-presets.js';
import { ProactiveEngine } from '../src/kernel/proactive.js';
import { COMMON_PROVIDER_CATALOG } from '../src/kernel/provider-catalog.js';
import {
  createRerankDecisionProvider,
  detectDecisionProviderKind,
  resolveGoogleDecisionUrl,
  resolveRerankUrl,
  type DecisionProvider,
} from '../src/kernel/providers/decision.js';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { ModelRouter } from '../src/kernel/router.js';
import { ADMIN_UI_CORE_JS } from '../src/server/admin-ui-core.js';
import { ADMIN_UI_PAGES_CAPABILITIES_JS } from '../src/server/admin-ui-pages-capabilities.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase, type AgentRecord } from '../src/storage/db.js';

const tmpDirs: string[] = [];
const dbs: HostDatabase[] = [];
const servers: HostServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeAgent(
  db: HostDatabase,
  opts: { id: string; ownerUserId: string; name: string; title?: string; description?: string; isGroup?: boolean },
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
    title: opts.title ?? opts.name,
    description: opts.description ?? '',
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
    isGroup: Boolean(opts.isGroup),
    voice: {},
    createdAtMs: now,
    updatedAtMs: now,
  });
  return db.getAgentRecord(opts.id)!;
}

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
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

describe('Phase 2A: rerank classification, URL overrides & adapter', () => {
  it('classifies rerank models as decision while preserving embedding models as embedding', () => {
    expect(classifyModelModality('rerank-v3.5')).toBe('decision');
    expect(classifyModelModality('BAAI/bge-reranker-v2-m3')).toBe('decision');
    expect(classifyModelModality('jina-reranker-v2-base-multilingual')).toBe('decision');
    expect(classifyModelModality('custom-model', { type: 'rerank' })).toBe('decision');
    expect(classifyModelModality('custom-out', { outputModalities: ['rerank'] })).toBe('decision');

    expect(classifyModelModality('BAAI/bge-m3')).toBe('embedding');
    expect(classifyModelModality('text-embedding-3-large')).toBe('embedding');
    expect(classifyModelModality('custom-emb', { type: 'embedding' })).toBe('embedding');
  });

  it('resolves endpoint overrides and detects rerank provider kind cleanly', () => {
    expect(resolveRerankUrl('https://api.cohere.com/v2')).toBe('https://api.cohere.com/v2/rerank');
    expect(resolveRerankUrl('https://api.jina.ai/v1/rerank')).toBe('https://api.jina.ai/v1/rerank');
    expect(resolveRerankUrl('https://proxy.example.com', 'https://custom.example.com/v2/rerank')).toBe(
      'https://custom.example.com/v2/rerank',
    );
    expect(
      resolveGoogleDecisionUrl(
        'https://generativelanguage.googleapis.com/v1beta/openai',
        'gemini-decision-1',
        'https://proxy.example.com/v1beta/models/gemini-decision-1:createDecision',
      ),
    ).toBe('https://proxy.example.com/v1beta/models/gemini-decision-1:createDecision');

    expect(detectDecisionProviderKind({ baseUrl: 'https://api.cohere.com/v2' }, 'rerank-v3.5')).toBe('rerank');
    expect(
      detectDecisionProviderKind(
        { baseUrl: 'https://relay.example.com/v1', extraEndpoints: { decision: 'https://relay.example.com/rerank' } },
        'custom-decision',
      ),
    ).toBe('rerank');
    expect(
      detectDecisionProviderKind(
        {
          baseUrl: 'https://relay.example.com/v1',
          extraEndpoints: { decision: 'https://relay.example.com/v1beta/models/d1:createDecision' },
        },
        'custom-decision',
      ),
    ).toBe('google-decision');
    expect(
      detectDecisionProviderKind(
        {
          baseUrl: 'https://relay.example.com/v1',
          extraEndpoints: { decision: 'https://relay.example.com/v2/rerank' },
        },
        'gemini-decision-1',
      ),
    ).toBe('google-decision');
    expect(
      detectDecisionProviderKind(
        {
          baseUrl: 'https://relay.example.com/v1',
          extraEndpoints: { decision: 'https://relay.example.com/v2/rerank' },
        },
        'omni-moderation-latest',
      ),
    ).toBe('openai-moderation');
    expect(
      resolveGoogleDecisionUrl(
        'https://generativelanguage.googleapis.com/v1beta/openai',
        'gemini-decision-1',
        'https://relay.example.com/v2/rerank',
      ),
    ).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
    expect(
      resolveRerankUrl('https://api.cohere.com/v2', 'https://relay.example.com/v1/moderations'),
    ).toBe('https://api.cohere.com/v2/rerank');
  });

  it('executes /rerank requests, picks top candidate, enforces minScore, and handles edge cases', async () => {
    const captured: Array<{ url: string; body: Record<string, unknown>; auth?: string }> = [];
    let nextResults: Array<{ index: number; relevance_score: number }> = [
      { index: 1, relevance_score: 0.88 },
      { index: 0, relevance_score: 0.12 },
    ];
    let status = 200;

    const mockFetch: FetchLike = async (url, init) => {
      captured.push({
        url,
        body: JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>,
        auth: (init.headers as Record<string, string> | undefined)?.Authorization,
      });
      if (status !== 200) {
        return new Response('rerank error', { status });
      }
      return new Response(JSON.stringify({ results: nextResults }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const prov = createRerankDecisionProvider(
      {
        id: 'prov-cohere',
        model: 'rerank-v3.5',
        baseUrl: 'https://api.cohere.com/v2',
        endpointUrl: 'https://custom.cohere.local/v2/rerank',
        apiKey: 'co-test-key',
        minScore: 0.5,
      },
      mockFetch,
    );

    // Empty candidates short-circuits without network call
    const emptyRes = await prov.decide({ input: 'hi', candidates: [] });
    expect(emptyRes.label).toBeNull();
    expect(captured).toHaveLength(0);

    const res = await prov.decide({
      instruction: 'Pick best action',
      input: 'User says thanks',
      candidates: ['ALL', 'SILENT'],
    });
    expect(res.label).toBe('SILENT');
    expect(res.score).toBe(0.88);
    expect(captured[0]!.url).toBe('https://custom.cohere.local/v2/rerank');
    expect(captured[0]!.auth).toBe('Bearer co-test-key');
    expect(captured[0]!.body.model).toBe('rerank-v3.5');
    expect(captured[0]!.body.documents).toEqual(['ALL', 'SILENT']);

    // Score below minScore returns null label
    nextResults = [{ index: 0, relevance_score: 0.3 }];
    const lowRes = await prov.decide({ input: 'ambiguous', candidates: ['ALL', 'SILENT'] });
    expect(lowRes.label).toBeNull();
    expect(lowRes.rawLabel).toBe('ALL');

    // Non-OK status throws ProviderError
    status = 502;
    await expect(prov.decide({ input: 'fail', candidates: ['ALL', 'SILENT'] })).rejects.toThrow(/HTTP 502/);

    // Timeout abort propagates cleanly
    const slowFetch: FetchLike = async (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    const slowProv = createRerankDecisionProvider(
      { id: 'slow', model: 'rerank-v3.5', baseUrl: 'https://api.cohere.com/v2', apiKey: 'k' },
      slowFetch,
    );
    await expect(slowProv.decide({ input: 'slow', candidates: ['A', 'B'], timeoutMs: 25 })).rejects.toThrow(
      /aborted/i,
    );
  });
});

describe('Phase 2B: unified LLM onboarding for decision models', () => {
  it('ships dedicated decision presets and built-in decision models on LLM presets', () => {
    const cohere = COMMON_PROVIDER_CATALOG.find((p) => p.id === 'cohere-decision');
    const jina = COMMON_PROVIDER_CATALOG.find((p) => p.id === 'jina-rerank');
    expect(cohere?.category).toBe('decision');
    expect(cohere?.extraEndpoints?.decision).toBe('https://api.cohere.com/v2/rerank');
    expect(jina?.category).toBe('decision');
    expect(jina?.freeTier).toBe(true);

    const openai = COMMON_PROVIDER_CATALOG.find((p) => p.id === 'openai-official');
    const gemini = COMMON_PROVIDER_CATALOG.find((p) => p.id === 'gemini-free');
    const groq = COMMON_PROVIDER_CATALOG.find((p) => p.id === 'groq-free');
    const silicon = COMMON_PROVIDER_CATALOG.find((p) => p.id === 'siliconflow-free');
    expect(openai?.mediaModels?.some((m) => m.id === 'omni-moderation-latest' && m.modality === 'decision')).toBe(true);
    expect(gemini?.mediaModels?.some((m) => m.id === 'gemini-decision-1' && m.modality === 'decision')).toBe(true);
    expect(groq?.mediaModels?.some((m) => m.id === 'meta-llama/llama-guard-4-12b' && m.modality === 'decision')).toBe(true);
    expect(silicon?.mediaModels?.some((m) => m.id === 'BAAI/bge-reranker-v2-m3' && m.modality === 'decision')).toBe(true);
  });

  it('quick-connects mixed and decision-only presets safely without hijacking defaultRoute', () => {
    const db = new HostDatabase(makeTempDir('rokbot-qc-decision-'));
    dbs.push(db);
    db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'prov-main', name: 'Main', apiFormat: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'k0' }],
        profiles: [{ id: 'prof-main', name: 'Main Chat', providerId: 'prov-main', model: 'gpt-4o' }],
        defaultRoute: { profileId: 'prof-main', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );

    // 1) Mixed preset (gemini-free) with setAsDecisionGate binds decisionGate while preserving defaultRoute
    const gemRes = quickConnectPreset(db, {
      presetId: 'gemini-free',
      apiKey: 'g-key',
      model: 'gemini-2.5-flash',
      setAsDefault: false,
      setAsDecisionGate: true,
    });
    expect(gemRes.defaultRouteChanged).toBe(false);
    expect(gemRes.decisionGateChanged).toBe(true);
    expect(gemRes.decisionProfileId).toBeTruthy();
    expect(gemRes.config.defaultRoute?.profileId).toBe('prof-main');
    expect(gemRes.config.scenarioRoutes?.decisionGate?.profileId).toBe(gemRes.decisionProfileId);

    // 2) Decision-only preset (cohere-decision) refuses to hijack defaultRoute even if setAsDefault=true
    const cohRes = quickConnectPreset(db, {
      presetId: 'cohere-decision',
      apiKey: 'co-key',
      models: [],
      setAsDefault: true,
      setAsDecisionGate: true,
    });
    expect(cohRes.defaultRouteChanged).toBe(false);
    expect(cohRes.decisionGateChanged).toBe(true);
    expect(cohRes.config.defaultRoute?.profileId).toBe('prof-main');
    expect(cohRes.config.scenarioRoutes?.decisionGate?.profileId).toBe(cohRes.decisionProfileId);
    const savedCoh = db.getModelConfigRow().config.providers.find((p) => p.id === 'prov-cohere-decision');
    expect(savedCoh?.extraEndpoints?.decision).toBe('https://api.cohere.com/v2/rerank');

    // 3) Passing a decision model explicitly in `models` classifies it as decision & never sets defaultRoute
    const explicitRes = quickConnectPreset(db, {
      presetId: 'gemini-free',
      providerId: 'prov-gem-dec-only',
      apiKey: 'g-key-2',
      models: ['gemini-decision-1'],
      setAsDefault: true,
    });
    expect(explicitRes.defaultRouteChanged).toBe(false);
    expect(explicitRes.config.defaultRoute?.profileId).toBe('prof-main');
    const synced = db.getJsonScope<Record<string, { models: Array<{ id: string; modality: string }> }>>(
      'model_catalog_synced_v2',
      {},
    );
    expect(synced['prov-gem-dec-only']?.models.find((m) => m.id === 'gemini-decision-1')?.modality).toBe('decision');
  });

  it('supports target=decision in apply-default and routes testProfile / test-models to native decision endpoints', async () => {
    const hitUrls: string[] = [];
    const mockFetch: FetchLike = async (url, init) => {
      hitUrls.push(url);
      if (url.includes('/v1beta/decisions')) {
        return new Response(JSON.stringify({ answers: { decision: { type: 'choice', choice: 'OK', confidence: 0.99 } } }), { status: 200 });
      }
      if (url.includes('/v1/decisions')) {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        if (body.state !== undefined) {
          return new Response(JSON.stringify({ answers: { decision: { type: 'choice', choice: 'OK', confidence: 0.97 } } }), { status: 200 });
        }
        return new Response(JSON.stringify({ answers: [{ name: 'decision', type: 'choice', choice: 'OK', confidence: 0.98 }] }), { status: 200 });
      }
      if (url.includes('/moderations')) {
        return new Response(JSON.stringify({ results: [{ flagged: false }] }), { status: 200 });
      }
      if (url.includes('/rerank')) {
        return new Response(JSON.stringify({ results: [{ index: 0, relevance_score: 0.95 }] }), { status: 200 });
      }
      return new Response('unexpected chat endpoint', { status: 404 });
    };

    const server = createHostServer({
      dataDir: makeTempDir('rokbot-decision-api-'),
      port: 0,
      forceDemoLlm: false,
      fetchImpl: mockFetch,
    });
    servers.push(server);
    await server.start(false);

    const setupRes = await fetch(`${server.url}/admin/api/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'password-1234', displayName: 'Admin' }),
    });
    const cookie = (setupRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    const hdrs = { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: cookie };

    server.db.saveModelConfig(
      {
        version: 1,
        providers: [
          {
            id: 'prov-gem',
            name: 'Gemini',
            apiFormat: 'openai',
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
            apiKey: 'gk',
          },
          {
            id: 'prov-oa',
            name: 'OpenAI',
            apiFormat: 'openai',
            baseUrl: 'https://api.openai.com/v1',
            apiKey: 'ok',
          },
          {
            id: 'prov-co',
            name: 'Cohere',
            apiFormat: 'openai',
            baseUrl: 'https://api.cohere.com/v2',
            extraEndpoints: { decision: 'https://api.cohere.com/v2/rerank' },
            apiKey: 'ck',
          },
        ],
        profiles: [
          { id: 'prof-chat', name: 'Chat', providerId: 'prov-oa', model: 'gpt-4o' },
          { id: 'prof-gem-d', name: 'Gem D', providerId: 'prov-gem', model: 'gemini-decision-1' },
          { id: 'prof-oa-m', name: 'OA Mod', providerId: 'prov-oa', model: 'omni-moderation-latest' },
          { id: 'prof-co-r', name: 'Co Rerank', providerId: 'prov-co', model: 'rerank-v3.5' },
        ],
        defaultRoute: { profileId: 'prof-chat', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
    server.router.reloadFromDb();

    // apply-default target=decision binds decisionGate without touching defaultRoute
    const applyRes = await fetch(`${server.url}/admin/api/model/providers/prov-co/apply-default`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ target: 'decision', model: 'rerank-v3.5', displayName: 'Cohere Rerank v3.5' }),
    });
    expect(applyRes.ok).toBe(true);
    const applyJson = (await applyRes.json()) as {
      ok: boolean;
      target: string;
      profileId: string;
      config: { defaultRoute?: { profileId?: string }; scenarioRoutes?: { decisionGate?: { profileId?: string } } };
    };
    expect(applyJson.ok).toBe(true);
    expect(applyJson.target).toBe('decision');
    expect(applyJson.config.defaultRoute?.profileId).toBe('prof-chat');
    expect(applyJson.config.scenarioRoutes?.decisionGate?.profileId).toBe('prof-co-r');

    // testProfile dispatches all 3 decision adapters
    const tGem = await server.router.testProfile('prof-gem-d');
    const tMod = await server.router.testProfile('prof-oa-m');
    const tRer = await server.router.testProfile('prof-co-r');
    expect(tGem.ok).toBe(true);
    expect(tMod.ok).toBe(true);
    expect(tRer.ok).toBe(true);
    expect(tMod.reply).toContain('Moderation OK');
    expect(tRer.reply).toContain('Rerank OK');

    // test-models batch route also dispatches to decision endpoints and honors inline extraEndpoints
    const tmRes = await fetch(`${server.url}/admin/api/model/providers/test-models`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        baseUrl: 'https://relay.example.com/v1',
        apiFormat: 'openai',
        apiKey: 'rk',
        models: ['gemini-decision-1', 'gpt-6-luna', 'microsoft/microsoft-decision-1', 'omni-moderation-latest', 'rerank-v3.5'],
        extraEndpoints: { decision: 'https://custom-rerank.example.com/v2/rerank' },
      }),
    });
    expect(tmRes.ok).toBe(true);
    const tmJson = (await tmRes.json()) as { results: Array<{ model: string; ok: boolean; status: number }> };
    expect(tmJson.results.every((r) => r.ok && r.status === 200)).toBe(true);
    expect(hitUrls.some((u) => u.includes('/v1beta/decisions'))).toBe(true);
    expect(hitUrls.some((u) => u.includes('/v1/decisions'))).toBe(true);
    expect(hitUrls.some((u) => u.includes('/moderations'))).toBe(true);
    expect(hitUrls.some((u) => u.includes('custom-rerank.example.com/v2/rerank'))).toBe(true);
  });
});

describe('Phase 2C: kernel decision hooks & telemetry', () => {
  it('arbitrates unmentioned group speakers (SILENT / single / ALL / fallback / moderation skip)', async () => {
    const db = new HostDatabase(makeTempDir('rokbot-group-arb-'));
    dbs.push(db);
    const m1 = makeAgent(db, { id: 'coder', ownerUserId: 'u1', name: 'Coder', title: 'Engineer' });
    const m2 = makeAgent(db, { id: 'writer', ownerUserId: 'u1', name: 'Writer', title: 'Copywriter' });

    const fakeProv = (label: string | null, kind: DecisionProvider['kind'] = 'google-decision', fail = false): DecisionProvider => ({
      id: 'fake',
      kind,
      model: 'm',
      async decide() {
        if (fail) throw new Error('boom');
        return { label, providerKind: kind, model: 'm', latencyMs: 12 };
      },
    });

    expect((await arbitrateUnmentionedGroupSpeakers(fakeProv('SILENT'), { members: [m1, m2], promptText: 'ok' })).action).toBe('silent');
    const single = await arbitrateUnmentionedGroupSpeakers(fakeProv('writer'), { members: [m1, m2], promptText: 'draft email' });
    expect(single.action).toBe('speak');
    expect(single.speakers.map((s) => s.id)).toEqual(['writer']);
    expect((await arbitrateUnmentionedGroupSpeakers(fakeProv('ALL'), { members: [m1, m2], promptText: 'thoughts?' })).speakers).toHaveLength(2);
    expect((await arbitrateUnmentionedGroupSpeakers(fakeProv(null, 'google-decision', true), { members: [m1, m2], promptText: 'hi' })).action).toBe('fallback');
    expect((await arbitrateUnmentionedGroupSpeakers(fakeProv('SILENT', 'openai-moderation'), { members: [m1, m2], promptText: 'ok' })).action).toBe('fallback');
  });

  it('skips bot replies end-to-end when AgentKernel group arbitration returns SILENT', async () => {
    let decisionCalls = 0;
    let chatCalls = 0;
    const mockFetch: FetchLike = async (url) => {
      if (url.includes('/v1beta/decisions')) {
        decisionCalls += 1;
        return new Response(
          JSON.stringify({ answers: { decision: { type: 'choice', choice: 'SILENT', confidence: 0.96 } } }),
          { status: 200 },
        );
      }
      chatCalls += 1;
      return new Response('should not run', { status: 500 });
    };

    const server = createHostServer({
      dataDir: makeTempDir('rokbot-kernel-silent-grp-'),
      port: 0,
      forceDemoLlm: false,
      fetchImpl: mockFetch,
    });
    servers.push(server);
    const admin = server.auth.setupFirstRun({
      username: 'admin',
      displayName: 'Admin',
      password: 'password123',
    });
    const m1 = makeAgent(server.db, { id: 'm1', ownerUserId: admin.id, name: 'Alpha' });
    const grp = makeAgent(server.db, { id: 'grp-silent', ownerUserId: admin.id, name: 'Room', isGroup: true });
    server.db.setGroupMembers(grp.id, [m1.id]);
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [
          {
            id: 'prov-gem',
            name: 'Gemini',
            apiFormat: 'openai',
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
            apiKey: 'gk',
          },
        ],
        profiles: [
          { id: 'prof-chat', name: 'Chat', providerId: 'prov-gem', model: 'gemini-2.5-flash' },
          { id: 'prof-gate', name: 'Gate', providerId: 'prov-gem', model: 'gemini-decision-1' },
        ],
        defaultRoute: { profileId: 'prof-chat', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: { decisionGate: { profileId: 'prof-gate', effort: 'default' } },
      },
      'ok',
      null,
    );
    server.router.reloadFromDb();

    server.kernel.sendPrompt({
      agentId: grp.id,
      userId: admin.id,
      prompt: 'noted, thanks!',
      clientNonce: 'n-silent-1',
    });
    await server.kernel.drainAgent(grp.id);

    expect(decisionCalls).toBe(1);
    expect(chatCalls).toBe(0);
    const botReplies = server.db
      .getTranscriptTail(grp.id, undefined, 20)
      .entries.filter((e) => e.kind === 'send-message' || (e.kind === 'message' && (e as { role?: string }).role === 'assistant'));
    expect(botReplies).toHaveLength(0);
    expect(server.router.getRoutingLog().some((l) => l.scenario === 'groupArbitration' && l.label === 'SILENT')).toBe(true);
  });

  it('gates ProactiveEngine.tick via decisionGate without consuming cooldown when SILENT', async () => {
    const db = new HostDatabase(makeTempDir('rokbot-proactive-gate-'));
    dbs.push(db);
    makeAgent(db, { id: 'bot-p', ownerUserId: 'u1', name: 'Helper' });
    const t0 = 1_700_000_000_000;
    db.db
      .prepare(
        `INSERT INTO proactive_configs (agent_id, enabled, cooldown_minutes, max_daily_messages, quiet_hours_mode, last_sent_at_ms, updated_at_ms)
         VALUES ('bot-p', 1, 60, 10, 'off', 0, ?)`,
      )
      .run(t0);
    db.appendTranscriptEntry('bot-p', {
      kind: 'message',
      id: 'u-1',
      role: 'user',
      content: 'hi',
      timestampMs: t0,
    });

    const triggers: string[] = [];
    const engine = new ProactiveEngine(db);
    engine.setTriggerHandler(async (_a, _u, p) => {
      triggers.push(p);
    });

    let gateMode: 'SILENT' | 'NOTIFY' | 'ERROR' = 'SILENT';
    engine.setDecisionGate(async () => {
      if (gateMode === 'ERROR') throw new Error('gate down');
      return gateMode;
    });

    expect(await engine.tick(t0 + 2 * 3_600_000)).toBe(0);
    expect(triggers).toHaveLength(0);
    const rowAfterSilent = db.db
      .prepare('SELECT last_sent_at_ms FROM proactive_configs WHERE agent_id = ?')
      .get('bot-p') as { last_sent_at_ms: number };
    expect(rowAfterSilent.last_sent_at_ms).toBe(0);
    const hist = db.getJsonScope<Array<{ decision: string }>>('proactive_history:u1', []);
    expect(hist.some((h) => h.decision === 'skipped_decision_gate')).toBe(true);

    // Fail-open on error
    gateMode = 'ERROR';
    expect(await engine.tick(t0 + 2 * 3_600_000)).toBe(1);
    expect(triggers).toHaveLength(1);
  });

  it('classifies mid-turn steer intent and semantic loop progress fail-safely', async () => {
    const mk = (label: string | null, kind: DecisionProvider['kind'] = 'google-decision', fail = false): DecisionProvider => ({
      id: 'f',
      kind,
      model: 'm',
      async decide() {
        if (fail) throw new Error('err');
        return { label, providerKind: kind, model: 'm', latencyMs: 5 };
      },
    });

    expect(
      (await decideMidTurnSteerIntent(mk('INTERRUPT_STEER'), { activeTurnSummary: 'edit file', incomingMessage: 'stop!' }))
        .decision,
    ).toBe('INTERRUPT_STEER');
    expect(
      (await decideMidTurnSteerIntent(mk('QUEUE_NEXT_TURN'), { activeTurnSummary: 'edit file', incomingMessage: 'new topic' }))
        .decision,
    ).toBe('QUEUE_NEXT_TURN');
    expect(
      (await decideMidTurnSteerIntent(mk('QUEUE_NEXT_TURN', 'openai-moderation'), { activeTurnSummary: 'a', incomingMessage: 'b' }))
        .decision,
    ).toBeNull();
    expect(
      (await decideMidTurnSteerIntent(mk(null, 'google-decision', true), { activeTurnSummary: 'a', incomingMessage: 'b' }))
        .decision,
    ).toBeNull();

    expect((await decideSemanticLoopProgress(mk('STUCK_LOOP'), { recentSteps: ['s1', 's2'] })).decision).toBeNull();
    expect((await decideSemanticLoopProgress(mk('STUCK_LOOP'), { recentSteps: ['s1', 's2', 's3'] })).decision).toBe('STUCK_LOOP');
    expect((await decideSemanticLoopProgress(mk('PROGRESSING'), { recentSteps: ['s1', 's2', 's3'] })).decision).toBe('PROGRESSING');
    expect(
      (await decideSemanticLoopProgress(mk('STUCK_LOOP', 'openai-moderation'), { recentSteps: ['s1', 's2', 's3'] }))
        .decision,
    ).toBeNull();
    expect(
      (await decideSemanticLoopProgress(mk(null, 'google-decision', true), { recentSteps: ['s1', 's2', 's3'] })).decision,
    ).toBeNull();
  });

  it('records decision telemetry cleanly in ModelRouter.getRoutingLog without populating error on ok=true', () => {
    const db = new HostDatabase(makeTempDir('rokbot-log-dec-'));
    dbs.push(db);
    const router = new ModelRouter(db, { forceDemo: true });
    router.recordDecisionLog({
      agentId: 'main',
      scenario: 'proactiveGate',
      providerId: 'prov-gem',
      model: 'gemini-decision-1',
      ok: true,
      label: 'SILENT',
      latencyMs: 42,
    });
    const logs = router.getRoutingLog();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      agentId: 'main',
      scenario: 'proactiveGate',
      model: 'gemini-decision-1',
      ok: true,
      label: 'SILENT',
      latencyMs: 42,
    });
    expect(logs[0]?.error).toBeUndefined();
  });
});

describe('Phase 2D: Admin UI compilation & unified onboarding markers', () => {
  it('compiles Admin UI scripts cleanly and includes unified decision onboarding markers', () => {
    expect(() => new vm.Script(ADMIN_UI_CORE_JS)).not.toThrow();
    expect(() => new vm.Script(ADMIN_UI_PAGES_CAPABILITIES_JS)).not.toThrow();
    for (const marker of [
      'qcApplyDecisionGate',
      'pmEpDecision',
      'pmBindDecisionGate',
      'pdmEpDecision',
      'data-apply-target="decision"',
      'isUiDecisionModelId',
      "['decision', t('决策 / 审核', 'Decision & Guardrail')]",
    ]) {
      expect(ADMIN_UI_PAGES_CAPABILITIES_JS, marker).toContain(marker);
    }
  });
});
