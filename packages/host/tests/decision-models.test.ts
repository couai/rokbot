import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { ModelModalitySchema, ScenarioKeySchema } from '@rokbot/protocol';
import { classifyAutoReviewAction } from '../src/kernel/auto-review.js';
import { classifyModelModality, countModelsByModality } from '../src/kernel/model-catalog.js';
import {
  createChatClassifierDecisionProvider,
  createGoogleDecisionProvider,
  createOpenAiDecisionProvider,
  createOpenAiModerationProvider,
  createSystemOneDecisionProvider,
  detectDecisionProviderKind,
  matchDecisionLabel,
  resolveGoogleDecisionUrl,
  resolveOpenAiDecisionUrl,
  resolveSystemOneDecisionUrl,
} from '../src/kernel/providers/decision.js';
import type { FetchLike, LlmProvider, StreamEvent } from '../src/kernel/providers/types.js';
import { ModelRouter } from '../src/kernel/router.js';
import { ADMIN_UI_CORE_JS } from '../src/server/admin-ui-core.js';
import { ADMIN_UI_PAGES_CAPABILITIES_JS } from '../src/server/admin-ui-pages-capabilities.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';

const tmpDirs: string[] = [];
const dbs: HostDatabase[] = [];
const servers: HostServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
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

describe('Phase 0: decision modality classification and catalog isolation', () => {
  it('extends protocol schemas with decision modality and decisionGate scenario', () => {
    expect(ModelModalitySchema.options).toContain('decision');
    expect(ScenarioKeySchema.options).toContain('decisionGate');
  });

  it('classifies decision/moderation/guardrail models without affecting chat models', () => {
    expect(
      classifyModelModality('gemini-decision-1', {
        supportedGenerationMethods: ['createDecision'],
        maxOutputTokens: 1,
      }),
    ).toBe('decision');
    expect(classifyModelModality('google/gemini-decision-2')).toBe('decision');
    expect(classifyModelModality('gpt-6-luna')).toBe('decision');
    expect(classifyModelModality('openai/gpt-6-luna')).toBe('decision');
    expect(classifyModelModality('microsoft/microsoft-decision-1')).toBe('decision');
    expect(classifyModelModality('d1-ultra')).toBe('decision');
    expect(classifyModelModality('liquid/d1-mini')).toBe('decision');
    expect(classifyModelModality('perplexity/decider')).toBe('decision');
    expect(classifyModelModality('cloudflare/clef')).toBe('decision');
    expect(classifyModelModality('omni-moderation-latest')).toBe('decision');
    expect(classifyModelModality('text-moderation-007')).toBe('decision');
    expect(classifyModelModality('jev-latest')).toBe('decision');
    expect(classifyModelModality('meta-llama/llama-guard-3-8b')).toBe('decision');
    expect(classifyModelModality('google/shieldgemma-2b')).toBe('decision');
    expect(classifyModelModality('custom-router', { type: 'decision' })).toBe('decision');
    expect(classifyModelModality('custom-single-token', { supportedGenerationMethods: ['score'], maxOutputTokens: 1 })).toBe('decision');
    expect(
      classifyModelModality('gemini-2.5-flash', {
        supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
        maxOutputTokens: 8192,
      }),
    ).toBe('chat');
  });

  it('counts decision models and excludes them from autoImportChatProfiles during syncCatalog', async () => {
    const counts = countModelsByModality([
      { id: 'gpt-4o', displayName: 'GPT-4o', modality: 'chat', source: 'live' },
      { id: 'gemini-decision-1', displayName: 'Gemini Decision 1', modality: 'decision', source: 'live' },
    ]);
    expect(counts.chat).toBe(1);
    expect(counts.decision).toBe(1);

    const db = new HostDatabase(makeTempDir('rokbot-decision-sync-'));
    dbs.push(db);
    db.saveModelConfig(
      {
        version: 1,
        providers: [
          {
            id: 'prov-google',
            name: 'Google',
            apiFormat: 'openai',
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
            apiKey: 'gkey-test',
          },
        ],
        profiles: [],
        defaultRoute: null,
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );

    const syncHeaders: Record<string, string>[] = [];
    const mockFetch: FetchLike = async (_url, init) => {
      syncHeaders.push((init.headers ?? {}) as Record<string, string>);
      return new Response(
        JSON.stringify({
          models: [
            {
              name: 'models/gemini-decision-1',
              displayName: 'Gemini Decision 1',
              outputTokenLimit: 1,
              supportedGenerationMethods: ['createDecision'],
            },
            {
              name: 'models/gemini-2.5-flash',
              displayName: 'Gemini 2.5 Flash',
              outputTokenLimit: 8192,
              supportedGenerationMethods: ['generateContent'],
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const router = new ModelRouter(db, { forceDemo: false, fetchImpl: mockFetch });
    const res = await router.syncCatalog({ providerId: 'prov-google', autoImportChatProfiles: true });
    expect(res.ok).toBe(true);
    expect(syncHeaders[0]?.['x-goog-api-key']).toBe('gkey-test');
    expect(syncHeaders[0]?.Authorization).toBeUndefined();
    // Live gemini-decision-1 + built-in gemini-decision-2 from gemini-free provider catalog
    expect(res.counts?.decision).toBe(2);
    expect(res.counts?.chat).toBe(1);
    const updatedCfg = db.getModelConfigRow().config;
    expect(updatedCfg.profiles.some((p) => p.model === 'gemini-decision-1')).toBe(false);
    expect(updatedCfg.profiles.some((p) => p.model === 'gemini-decision-2')).toBe(false);
    expect(updatedCfg.profiles.some((p) => p.model === 'gemini-2.5-flash')).toBe(true);

    // /v1beta/openai endpoints must retain Authorization: Bearer instead of x-goog-api-key
    db.saveModelConfig(
      {
        version: 1,
        providers: [
          {
            id: 'prov-google-oa',
            name: 'Google OpenAI Compat',
            apiFormat: 'openai',
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
            apiKey: 'gkey-oa-test',
          },
        ],
        profiles: [],
        defaultRoute: null,
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
    const oaSyncHeaders: Record<string, string>[] = [];
    const oaRouter = new ModelRouter(db, {
      forceDemo: false,
      fetchImpl: async (_url, init) => {
        oaSyncHeaders.push((init.headers ?? {}) as Record<string, string>);
        return new Response(
          JSON.stringify({ data: [{ id: 'gemini-2.5-flash' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    const oaRes = await oaRouter.syncCatalog({ providerId: 'prov-google-oa', autoImportChatProfiles: false });
    expect(oaRes.ok).toBe(true);
    expect(oaSyncHeaders[0]?.Authorization).toBe('Bearer gkey-oa-test');
    expect(oaSyncHeaders[0]?.['x-goog-api-key']).toBeUndefined();
  });
});

describe('Phase 1A: DecisionProvider adapters', () => {
  it('normalizes Google OpenAI-compat URLs to /v1beta/decisions, sends real Decisions payload, and authenticates via x-goog-api-key or OAuth Bearer', async () => {
    expect(
      resolveGoogleDecisionUrl('https://generativelanguage.googleapis.com/v1beta/openai', 'models/gemini-decision-1'),
    ).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
    expect(
      resolveGoogleDecisionUrl('http://192.168.1.170:2048/v1', 'gemini-decision-2'),
    ).toBe('http://192.168.1.170:2048/v1beta/decisions');

    const captured: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const mockFetch: FetchLike = async (url, init) => {
      captured.push({
        url,
        headers: (init.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({
          answers: {
            decision: {
              type: 'choice',
              choice: 'ALLOW',
              probabilities: { ALLOW: 0.99, NEED_LLM_REVIEW: 0.008, BLOCK: 0.002 },
              confidence: 0.99,
            },
          },
          usage: { total_input_tokens: 42, total_output_tokens: 0, total_tokens: 42 },
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      );
    };

    const apiKeyProv = createGoogleDecisionProvider(
      {
        id: 'prov-g',
        model: 'gemini-decision-2',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        apiKey: 'g-api-key',
        authMode: 'api-key',
      },
      mockFetch,
    );
    const res1 = await apiKeyProv.decide({
      instruction: 'Check safety',
      input: 'ls',
      candidates: ['ALLOW', 'NEED_LLM_REVIEW', 'BLOCK'],
    });
    expect(res1.label).toBe('ALLOW');
    expect(res1.score).toBe(0.99);
    expect(captured[0]!.url).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
    expect(captured[0]!.headers['x-goog-api-key']).toBe('g-api-key');
    expect(captured[0]!.body).toEqual({
      model: 'gemini-decision-2',
      input: 'ls',
      questions: {
        decision: {
          type: 'choice',
          instructions: 'Check safety',
          criteria: {
            ALLOW: 'ALLOW',
            NEED_LLM_REVIEW: 'NEED_LLM_REVIEW',
            BLOCK: 'BLOCK',
          },
        },
      },
    });

    const oauthProv = createGoogleDecisionProvider(
      {
        id: 'prov-g',
        model: 'gemini-decision-1',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'oauth-tok',
        authMode: 'oauth',
      },
      mockFetch,
    );
    await oauthProv.decide({ input: 'ls', candidates: ['ALLOW', 'BLOCK'] });
    expect(captured[1]!.headers.Authorization).toBe('Bearer oauth-tok');
    expect(captured[1]!.headers['x-goog-api-key']).toBeUndefined();
  });

  it('supports OpenAI /v1/decisions (gpt-6-luna) and System-One Decisions (microsoft-decision-1, d1-ultra, jev)', async () => {
    expect(resolveOpenAiDecisionUrl('https://api.openai.com/v1')).toBe('https://api.openai.com/v1/decisions');
    expect(resolveOpenAiDecisionUrl('https://api.openai.com')).toBe('https://api.openai.com/v1/decisions');
    expect(resolveSystemOneDecisionUrl('https://openrouter.ai/api/v1')).toBe('https://openrouter.ai/api/v1/decisions');
    expect(resolveSystemOneDecisionUrl('https://foundry.example.com/providers/microsoft/v1/systemone')).toBe(
      'https://foundry.example.com/providers/microsoft/v1/systemone',
    );

    expect(detectDecisionProviderKind({ baseUrl: 'https://api.openai.com/v1' }, 'gpt-6-luna')).toBe('openai-decision');
    expect(
      detectDecisionProviderKind({ baseUrl: 'https://openrouter.ai/api/v1' }, 'microsoft/microsoft-decision-1'),
    ).toBe('systemone-decision');
    expect(detectDecisionProviderKind({ baseUrl: 'https://relay.example.com/v1' }, 'd1-ultra')).toBe(
      'systemone-decision',
    );
    expect(detectDecisionProviderKind({ baseUrl: 'https://relay.example.com/v1' }, 'jev-latest')).toBe(
      'systemone-decision',
    );

    const oaCaptured: Array<{ url: string; body: Record<string, unknown>; auth?: string }> = [];
    const oaProv = createOpenAiDecisionProvider(
      { id: 'prov-oa', model: 'gpt-6-luna', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-oa' },
      async (url, init) => {
        const hdrs = (init.headers ?? {}) as Record<string, string>;
        oaCaptured.push({
          url,
          body: JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>,
          auth: hdrs.Authorization,
        });
        return new Response(
          JSON.stringify({
            model: 'gpt-6-luna',
            answers: [{ name: 'decision', type: 'choice', choice: 'complex', confidence: 0.94 }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    );
    const oaRes = await oaProv.decide({
      instruction: 'Classify prompt complexity',
      input: 'Refactor the distributed consensus engine',
      candidates: ['simple', 'medium', 'complex'],
    });
    expect(oaRes.label).toBe('complex');
    expect(oaRes.score).toBe(0.94);
    expect(oaRes.providerKind).toBe('openai-decision');
    expect(oaCaptured[0]!.url).toBe('https://api.openai.com/v1/decisions');
    expect(oaCaptured[0]!.auth).toBe('Bearer sk-oa');
    expect(oaCaptured[0]!.body).toEqual({
      model: 'gpt-6-luna',
      input: 'Refactor the distributed consensus engine',
      questions: [
        {
          name: 'decision',
          type: 'choice',
          instructions: 'Classify prompt complexity',
          choices: ['simple', 'medium', 'complex'],
        },
      ],
    });

    // Predicate (< 2 candidates) boolean responses (`value` / `answer`) are also parsed cleanly
    const oaPredTrue = createOpenAiDecisionProvider(
      { id: 'prov-oa', model: 'gpt-6-luna', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-oa' },
      async () =>
        new Response(
          JSON.stringify({
            model: 'gpt-6-luna',
            answers: [{ name: 'decision', type: 'predicate', value: true, confidence: 0.91 }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    const predTrueRes = await oaPredTrue.decide({
      instruction: 'Is this safe?',
      input: 'echo hi',
      candidates: ['YES'],
    });
    expect(predTrueRes.label).toBe('YES');
    expect(predTrueRes.score).toBe(0.91);

    const oaPredFalse = createOpenAiDecisionProvider(
      { id: 'prov-oa', model: 'gpt-6-luna', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-oa' },
      async () =>
        new Response(
          JSON.stringify({
            model: 'gpt-6-luna',
            answers: [{ name: 'decision', type: 'predicate', answer: false }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    const predFalseRes = await oaPredFalse.decide({
      instruction: 'Is this safe?',
      input: 'rm -rf /',
      candidates: [],
    });
    expect(predFalseRes.label).toBe('NO');
    expect(predFalseRes.score).toBe(0);

    const sysCaptured: Array<{ url: string; body: Record<string, unknown> }> = [];
    const sysProv = createSystemOneDecisionProvider(
      {
        id: 'prov-or',
        model: 'microsoft/microsoft-decision-1',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'sk-or',
      },
      async (url, init) => {
        sysCaptured.push({
          url,
          body: JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>,
        });
        return new Response(
          JSON.stringify({
            answers: {
              decision: {
                type: 'choice',
                choice: 'ALLOW',
                probabilities: { ALLOW: 0.96, BLOCK: 0.04 },
                confidence: 0.96,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    );
    const sysRes = await sysProv.decide({
      instruction: 'Evaluate tool safety',
      input: 'list files in workspace',
      candidates: ['ALLOW', 'BLOCK'],
    });
    expect(sysRes.label).toBe('ALLOW');
    expect(sysRes.score).toBe(0.96);
    expect(sysRes.providerKind).toBe('systemone-decision');
    expect(sysCaptured[0]!.url).toBe('https://openrouter.ai/api/v1/decisions');
    expect(sysCaptured[0]!.body).toEqual({
      model: 'microsoft/microsoft-decision-1',
      state: 'list files in workspace',
      questions: {
        decision: {
          type: 'choice',
          instructions: 'Evaluate tool safety',
          criteria: { ALLOW: 'ALLOW', BLOCK: 'BLOCK' },
        },
      },
    });
  });

  it('aborts Google decision calls cleanly on timeout', async () => {
    const slowFetch: FetchLike = async (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    const prov = createGoogleDecisionProvider(
      {
        id: 'prov-g',
        model: 'gemini-decision-1',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'k',
      },
      slowFetch,
    );
    await expect(prov.decide({ input: 'hi', timeoutMs: 25 })).rejects.toThrow(/aborted/i);
  });

  it('never returns ALLOW for unflagged OpenAI moderation results', async () => {
    let flagged = true;
    const mockFetch: FetchLike = async () =>
      new Response(
        JSON.stringify({
          results: [{ flagged, category_scores: { violence: flagged ? 0.91 : 0.01 } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const modProv = createOpenAiModerationProvider(
      { id: 'prov-oa', model: 'omni-moderation-latest', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-1' },
      mockFetch,
    );

    const rFlagged = await modProv.decide({ input: 'bad', candidates: ['ALLOW', 'NEED_LLM_REVIEW', 'BLOCK'] });
    expect(rFlagged.flagged).toBe(true);
    expect(rFlagged.label).toBe('BLOCK');

    flagged = false;
    const rUnflagged = await modProv.decide({ input: 'ok', candidates: ['ALLOW', 'NEED_LLM_REVIEW', 'BLOCK'] });
    expect(rUnflagged.flagged).toBe(false);
    expect(rUnflagged.label).toBeNull();
  });

  it('extracts unambiguous labels in chat-classifier fallback and rejects ambiguous output', async () => {
    let text = '  `complex`  ';
    const fakeLlm: LlmProvider = {
      id: 'fake',
      apiFormat: 'openai',
      async *stream(): AsyncIterable<StreamEvent> {
        yield { type: 'text', delta: text };
        yield { type: 'done', stopReason: 'stop' };
      },
    };
    const classifier = createChatClassifierDecisionProvider({
      id: 'prov-c',
      model: 'gpt-4o-mini',
      provider: fakeLlm,
    });
    expect((await classifier.decide({ input: 'design k8s', candidates: ['simple', 'medium', 'complex'] })).label).toBe('complex');
    text = 'maybe simple or complex';
    expect((await classifier.decide({ input: 'ambiguous', candidates: ['simple', 'medium', 'complex'] })).label).toBeNull();
    expect(matchDecisionLabel('ALLOW', ['ALLOW', 'BLOCK'])).toBe('ALLOW');
  });
});

describe('Phase 1B: adaptiveRouting in ModelRouter', () => {
  it('routes prompts to matched tier profiles and falls back safely on error/disabled/scenario', async () => {
    const db = new HostDatabase(makeTempDir('rokbot-adaptive-'));
    dbs.push(db);
    db.saveModelConfig(
      {
        version: 1,
        providers: [
          {
            id: 'prov-google',
            name: 'Google',
            apiFormat: 'openai',
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
            apiKey: 'g-key',
          },
        ],
        profiles: [
          { id: 'prof-simple', name: 'Simple', providerId: 'prov-google', model: 'gemini-2.5-flash-lite' },
          { id: 'prof-medium', name: 'Medium', providerId: 'prov-google', model: 'gemini-2.5-flash' },
          { id: 'prof-complex', name: 'Complex', providerId: 'prov-google', model: 'gemini-2.5-pro' },
        ],
        defaultRoute: { profileId: 'prof-medium', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
        adaptiveRouting: {
          enabled: true,
          classifierModel: 'gemini-decision-1',
          tiers: {
            simple: { profileId: 'prof-simple', effort: 'low' },
            medium: { profileId: 'prof-medium', effort: 'medium' },
            complex: { profileId: 'prof-complex', effort: 'high' },
          },
        },
      },
      'ok',
      null,
    );

    let mode: 'simple' | 'complex' | 'error' = 'simple';
    const mockFetch: FetchLike = async () => {
      if (mode === 'error') {
        return new Response('boom', { status: 500 });
      }
      return new Response(JSON.stringify({ decision: mode }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    const router = new ModelRouter(db, { forceDemo: false, fetchImpl: mockFetch });

    const simpleSnap = await router.resolveAdaptiveRouteSnapshot('main', 'hi');
    expect(simpleSnap.adaptiveTier).toBe('simple');
    expect(simpleSnap.orderedItems[0]).toEqual({ profileId: 'prof-simple', effort: 'low' });
    expect(simpleSnap.orderedItems[1]?.profileId).toBe('prof-medium');

    mode = 'complex';
    const complexSnap = await router.resolveAdaptiveRouteSnapshot('main', 'refactor distributed consensus');
    expect(complexSnap.adaptiveTier).toBe('complex');
    expect(complexSnap.orderedItems[0]).toEqual({ profileId: 'prof-complex', effort: 'high' });

    mode = 'error';
    const fallbackSnap = await router.resolveAdaptiveRouteSnapshot('main', 'fail safely');
    expect(fallbackSnap.adaptiveTier).toBeUndefined();
    expect(fallbackSnap.orderedItems[0]?.profileId).toBe('prof-medium');

    mode = 'simple';
    const scenarioSnap = await router.resolveAdaptiveRouteSnapshot('main', 'hi', { scenario: 'compaction' });
    expect(scenarioSnap.adaptiveTier).toBeUndefined();
    expect(scenarioSnap.orderedItems[0]?.profileId).toBe('prof-medium');
  });

  it('omits adaptiveRouting when classifierModel is empty during updateConfig', () => {
    const db = new HostDatabase(makeTempDir('rokbot-save-ar-'));
    dbs.push(db);
    const router = new ModelRouter(db, { forceDemo: true });
    router.updateConfig({
      version: 1,
      providers: [{ id: 'p1', name: 'P1', apiFormat: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'k' }],
      profiles: [{ id: 'prof-1', name: 'M1', providerId: 'p1', model: 'm1' }],
      defaultRoute: { profileId: 'prof-1', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
      adaptiveRouting: { enabled: false, classifierModel: '   ', tiers: null },
    } as never);
    expect(db.getModelConfigRow().config.adaptiveRouting).toBeUndefined();
  });
});

describe('Phase 1C: fail-safe autoReview Fast Gate', () => {
  it('fast-paths ALLOW, keeps high-risk heuristic priority, and falls through on BLOCK/error/moderation', async () => {
    let gateReply: string | 'error' = 'ALLOW';
    let modFlagged = false;
    let llmCalls = 0;
    let llmShouldFail = false;

    const mockFetch: FetchLike = async (url) => {
      if (url.includes('/v1beta/decisions')) {
        if (gateReply === 'error') return new Response('err', { status: 503 });
        return new Response(
          JSON.stringify({ answers: { decision: { type: 'choice', choice: gateReply, confidence: 0.98 } } }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          },
        );
      }
      if (url.includes('/moderations')) {
        return new Response(JSON.stringify({ results: [{ flagged: modFlagged }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      llmCalls += 1;
      if (llmShouldFail) {
        return new Response('llm down', { status: 500 });
      }
      return new Response(
        `data: ${JSON.stringify({
          id: 'chatcmpl-decision-test',
          object: 'chat.completion.chunk',
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                content: JSON.stringify({
                  decision: 'BLOCK',
                  blocked_effect: 'destructive_data_loss',
                  outbound_authorization: 'not_outbound',
                  reason: 'Needs manual approval from full LLM',
                  action_description: 'Execute tool action',
                }),
              },
              finish_reason: 'stop',
            },
          ],
        })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    };

    const server = createHostServer({
      dataDir: makeTempDir('rokbot-ar-gate-'),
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
    server.db.setHostSettings(admin.id, 'admin', {
      autoReviewInstructions: {
        isEnabled: true,
        allowInstructions: ['allow read-only status commands'],
        blockInstructions: ['block destructive deletes'],
      },
    });
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [
          {
            id: 'prov-google',
            name: 'Google',
            apiFormat: 'openai',
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
            apiKey: 'g-key',
          },
          {
            id: 'prov-oa',
            name: 'OpenAI',
            apiFormat: 'openai',
            baseUrl: 'https://api.openai.com/v1',
            apiKey: 'sk-key',
          },
        ],
        profiles: [
          { id: 'prof-chat', name: 'Chat', providerId: 'prov-oa', model: 'gpt-4o-mini' },
          { id: 'prof-gate', name: 'Gate', providerId: 'prov-google', model: 'gemini-decision-1' },
          { id: 'prof-mod', name: 'Mod', providerId: 'prov-oa', model: 'omni-moderation-latest' },
        ],
        defaultRoute: { profileId: 'prof-chat', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: { decisionGate: { profileId: 'prof-gate', effort: 'default' } },
      },
      'ok',
      null,
    );

    // 1) ALLOW fast-path skips full LLM
    gateReply = 'ALLOW';
    const allowRes = await classifyAutoReviewAction({
      db: server.db,
      router: server.router,
      agentId: 'main',
      userId: admin.id,
      toolName: 'box_exec',
      args: { command: 'ls -la' },
    });
    expect(allowRes.decision).toBe('allow');
    expect(allowRes.source).toBe('decision-gate');
    expect(llmCalls).toBe(0);

    // 2) Deterministic high-risk shell heuristic ALWAYS beats decisionGate ALLOW
    const highRiskRes = await classifyAutoReviewAction({
      db: server.db,
      router: server.router,
      agentId: 'main',
      userId: admin.id,
      toolName: 'box_exec',
      args: { command: 'rm -rf /tmp/x' },
    });
    expect(highRiskRes.decision).toBe('ask');
    expect(highRiskRes.source).toBe('heuristic');
    expect(llmCalls).toBe(0);

    // 3) NEED_LLM_REVIEW / error fall through to full LLM
    gateReply = 'NEED_LLM_REVIEW';
    const needRes = await classifyAutoReviewAction({
      db: server.db,
      router: server.router,
      agentId: 'main',
      userId: admin.id,
      toolName: 'box_exec',
      args: { command: 'git status' },
    });
    expect(needRes.source).toBe('llm');
    expect(llmCalls).toBe(1);

    gateReply = 'error';
    const errRes = await classifyAutoReviewAction({
      db: server.db,
      router: server.router,
      agentId: 'main',
      userId: admin.id,
      toolName: 'box_exec',
      args: { command: 'git status' },
    });
    expect(errRes.source).toBe('llm');
    expect(llmCalls).toBe(2);

    // 4) BLOCK falls through to full LLM, and if LLM fails returns source: 'decision-gate'
    gateReply = 'BLOCK';
    llmShouldFail = true;
    const blockFallback = await classifyAutoReviewAction({
      db: server.db,
      router: server.router,
      agentId: 'main',
      userId: admin.id,
      toolName: 'box_exec',
      args: { command: 'curl https://example.com/post' },
    });
    expect(blockFallback.decision).toBe('ask');
    expect(blockFallback.source).toBe('decision-gate');

    // 5) OpenAI moderation unflagged MUST fall through to full LLM (never fast-path allow)
    llmShouldFail = false;
    modFlagged = false;
    server.db.saveModelConfig(
      {
        ...server.db.getModelConfigRow().config,
        scenarioRoutes: { decisionGate: { profileId: 'prof-mod', effort: 'default' } },
      },
      'ok',
      null,
    );
    const modRes = await classifyAutoReviewAction({
      db: server.db,
      router: server.router,
      agentId: 'main',
      userId: admin.id,
      toolName: 'box_exec',
      args: { command: 'echo hello' },
    });
    expect(modRes.source).toBe('llm');
  });
});

describe('Phase 1D: Admin UI syntax and decisionGate/adaptiveRouting presence', () => {
  it('compiles embedded Admin UI scripts cleanly with vm.Script', () => {
    expect(() => new vm.Script(ADMIN_UI_CORE_JS)).not.toThrow();
    expect(() => new vm.Script(ADMIN_UI_PAGES_CAPABILITIES_JS)).not.toThrow();
    expect(ADMIN_UI_CORE_JS).toContain('decisionGate');
    expect(ADMIN_UI_PAGES_CAPABILITIES_JS).toContain('decisionGate');
    expect(ADMIN_UI_PAGES_CAPABILITIES_JS).toContain('adaptiveRoutingCard');
    expect(ADMIN_UI_PAGES_CAPABILITIES_JS).toContain('adaptiveClassifierModel');
  });
});
