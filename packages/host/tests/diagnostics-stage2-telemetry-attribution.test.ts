import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HOST_VERSION } from '../src/util/host-version.js';
import { upsertDiagnosticGrant } from '../src/kernel/diagnostics/grants.js';
import {
  attributePrefixChanges,
  computeBlockFingerprints,
} from '../src/kernel/diagnostics/prefix-attribution.js';
import { queryTurnDiagnostics, recordTurnDiagnostic } from '../src/kernel/diagnostics/turn-telemetry.js';
import { messageDigest } from '../src/kernel/engine/context-cache-tracker.js';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function bootTestHost() {
  const dir = makeTempDir('rokbot-diag-s2-');
  const server: HostServer = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: true,
    boxMode: 'none',
  });
  await server.start(false);
  cleanups.push(() => server.stop());

  const admin = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'admin-password-123',
  });
  const member = server.auth.createUser({
    username: 'alice',
    displayName: 'Alice',
    password: 'alice-password-123',
    role: 'member',
  });
  const memberToken = server.auth.pair(
    {
      deviceName: 'Alice Desk',
      platform: 'desktop',
      clientDeviceId: 'alice-s2',
      username: 'alice',
      password: 'alice-password-123',
    },
    server.url,
  ).token;

  return { server, admin, member, memberToken };
}

describe('diagnostics stage 2: turn/request/scenario telemetry, stage latencies, block fingerprints, prefix attribution & no raw prompts/secrets', () => {
  it('computes block fingerprints and separates facts from hypotheses across cold-start, warm-append, tools-changed, system-changed, and unreported cache', () => {
    const sys1: ChatMessage = { role: 'system', content: 'SECRET_SYSTEM_PROMPT_DO_NOT_STORE_XYZ' };
    const u1: ChatMessage = { role: 'user', content: 'USER_PROMPT_WITH_sk-secret1234567890' };
    const msgs1 = [sys1, u1];
    const dig1 = msgs1.map(messageDigest);
    const blocks1 = computeBlockFingerprints({
      messages: msgs1,
      messageDigests: dig1,
      toolsDigest: 'tools-v1-sha256',
      toolCount: 4,
    });
    const fp1 = {
      providerId: 'prov-1',
      model: 'claude-test',
      effort: 'default',
      toolsDigest: 'tools-v1-sha256',
      messageDigests: dig1,
      compactionSeq: 0,
      blockFingerprints: blocks1,
      committedAtMs: 1000,
    };

    const coldAttr = attributePrefixChanges({
      curFingerprint: fp1,
      curBlocks: blocks1,
      prefixStatus: 'cold-start',
      rebuildReason: 'none',
      cacheBreakReason: 'cold-start',
      cacheReported: false,
      inputTokens: 1200,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      cacheHitRate: null,
      nowMs: 1000,
      retentionMs: 300_000,
    });
    expect(coldAttr.facts.prefixStatus).toBe('cold-start');
    expect(coldAttr.facts.cacheReported).toBe(false);
    expect(coldAttr.facts.cacheReadTokens).toBeNull();
    expect(coldAttr.hypotheses.every((h) => h.kind === 'hypothesis')).toBe(true);
    expect(JSON.stringify(coldAttr)).not.toContain('SECRET_SYSTEM_PROMPT');
    expect(JSON.stringify(coldAttr)).not.toContain('sk-secret1234567890');

    // Warm append with unreported cache -> explicitly attributes unreported metrics, NOT zero hit rate
    const msgs2 = [sys1, u1, { role: 'assistant' as const, content: 'reply 1' }, { role: 'user' as const, content: 'follow up' }];
    const dig2 = msgs2.map(messageDigest);
    const blocks2 = computeBlockFingerprints({
      messages: msgs2,
      messageDigests: dig2,
      toolsDigest: 'tools-v1-sha256',
      toolCount: 4,
    });
    const fp2 = { ...fp1, messageDigests: dig2, blockFingerprints: blocks2, committedAtMs: 2000 };
    const warmUnreported = attributePrefixChanges({
      prevFingerprint: fp1,
      prevBlocks: blocks1,
      curFingerprint: fp2,
      curBlocks: blocks2,
      prefixStatus: 'warm-append',
      rebuildReason: 'none',
      cacheBreakReason: null,
      cacheReported: false,
      inputTokens: 5000,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      cacheHitRate: null,
      nowMs: 2000,
      retentionMs: 300_000,
    });
    expect(warmUnreported.changedBlocks).toEqual([]);
    expect(warmUnreported.hypotheses.map((h) => h.code)).toContain('provider_cache_metrics_unreported');

    // Tools changed
    const fpToolsChanged = { ...fp2, toolsDigest: 'tools-v2-sha256' };
    const toolsAttr = attributePrefixChanges({
      prevFingerprint: fp2,
      prevBlocks: blocks2,
      curFingerprint: fpToolsChanged,
      curBlocks: { ...blocks2, toolsDigest: 'tools-v2-sha256', toolCount: 5 },
      prefixStatus: 'tools-changed',
      rebuildReason: 'none',
      cacheBreakReason: 'tools-changed',
      cacheReported: true,
      inputTokens: 5500,
      cacheReadTokens: 0,
      cacheWriteTokens: 5500,
      cacheHitRate: 0,
      nowMs: 3000,
      retentionMs: 300_000,
    });
    expect(toolsAttr.changedBlocks).toContain('tools');
    expect(toolsAttr.hypotheses.map((h) => h.code)).toContain('tool_surface_mutation_broke_kv_prefix');

    // System prompt changed
    const msgsSysChanged: ChatMessage[] = [{ role: 'system', content: 'MODIFIED_SYSTEM_PROMPT' }, ...msgs2.slice(1)];
    const digSysChanged = msgsSysChanged.map(messageDigest);
    const blocksSysChanged = computeBlockFingerprints({
      messages: msgsSysChanged,
      messageDigests: digSysChanged,
      toolsDigest: 'tools-v2-sha256',
      toolCount: 5,
    });
    const sysAttr = attributePrefixChanges({
      prevFingerprint: fpToolsChanged,
      prevBlocks: blocks2,
      curFingerprint: { ...fpToolsChanged, messageDigests: digSysChanged },
      curBlocks: blocksSysChanged,
      prefixStatus: 'system-changed',
      rebuildReason: 'none',
      cacheBreakReason: 'system-changed',
      cacheReported: true,
      inputTokens: 5600,
      cacheReadTokens: 0,
      cacheWriteTokens: 5600,
      cacheHitRate: 0,
      nowMs: 4000,
      retentionMs: 300_000,
    });
    expect(sysAttr.changedBlocks).toContain('system');
    expect(sysAttr.facts.firstMismatchIndex).toBe(0);
    expect(sysAttr.hypotheses.map((h) => h.code)).toContain('system_prompt_mutation_broke_kv_prefix');
  });

  it('preserves null for missing timings/cache metrics, redacts secrets, and serves isolated DiagnoseLatencyAndCache', async () => {
    const { server, admin, member, memberToken } = await bootTestHost();
    const now = Date.now();
    const mainAgent = server.db.getAgentRecord('main')!;
    server.db.insertAgent({
      ...mainAgent,
      id: 'bot-alice',
      ownerUserId: member.id,
      name: 'AliceBot',
      isActive: false,
    });

    // Step 1: reported cache, has First event + First visible text
    recordTurnDiagnostic(server.db, {
      turnId: 'turn-1',
      requestId: 'req-1',
      agentId: 'main',
      botId: 'main',
      userId: admin.id,
      scenario: 'chat',
      stepIndex: 0,
      providerId: 'prov-1',
      profileId: 'prof-1',
      model: 'gpt-test',
      apiFormat: 'openai-responses',
      status: 'ok',
      errorCategory: null,
      promptAssemblyMs: 12,
      firstEventMs: 85,
      firstEventKind: 'reasoning',
      firstVisibleTextMs: 140,
      ttftMs: 140,
      reasoningMs: 55,
      generationMs: 320,
      toolExecutionMs: null,
      totalDurationMs: 460,
      retryCount: 0,
      failoverCount: 0,
      inputTokens: 2000,
      outputTokens: 150,
      reasoningTokens: 40,
      cacheReadTokens: 1500,
      cacheWriteTokens: 0,
      cacheReported: true,
      cacheHitRate: 0.75,
      prefixStatus: 'warm-append',
      blockFingerprints: { systemDigest: 'abcd1234', fullPrefixDigest: 'ef567890' },
      changedBlocks: [],
      attributionFacts: { prefixStatus: 'warm-append', cacheReported: true },
      attributionHypotheses: [{
        kind: 'hypothesis',
        code: 'warm_prefix_cache_hit',
        confidence: 'high',
        summary: 'Warm hit',
        evidence: ['cacheHitRate=0.750'],
      }],
      hostVersion: '0.3.15',
      createdAtMs: now - 1000,
    });

    // Step 2: unreported cache (NULL), tool-only step with no visible text (firstVisibleTextMs = null), secret in error string scrubbed
    recordTurnDiagnostic(server.db, {
      turnId: 'turn-2',
      requestId: 'req-2',
      agentId: 'main',
      botId: 'main',
      userId: admin.id,
      scenario: 'chat',
      stepIndex: 0,
      providerId: 'prov-2',
      profileId: 'prof-2',
      model: 'other-test',
      apiFormat: 'openai',
      status: 'error',
      errorCategory: 'Bearer sk-proj-supersecret1234567890 leaked',
      promptAssemblyMs: 8,
      firstEventMs: 60,
      firstEventKind: 'tool-call',
      firstVisibleTextMs: null,
      ttftMs: null,
      reasoningMs: null,
      generationMs: null,
      toolExecutionMs: 45,
      totalDurationMs: 120,
      retryCount: 1,
      failoverCount: 0,
      inputTokens: 900,
      outputTokens: null,
      reasoningTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      cacheReported: false,
      cacheHitRate: null,
      prefixStatus: 'cold-start',
      blockFingerprints: { systemDigest: 'abcd1234', fullPrefixDigest: '11223344' },
      changedBlocks: [],
      attributionFacts: { prefixStatus: 'cold-start', cacheReported: false },
      attributionHypotheses: [],
      hostVersion: '0.3.15',
      createdAtMs: now - 500,
    });

    // Alice's row must stay invisible to admin bot tool
    recordTurnDiagnostic(server.db, {
      turnId: 'turn-alice',
      requestId: 'req-alice',
      agentId: 'bot-alice',
      botId: 'bot-alice',
      userId: member.id,
      scenario: 'chat',
      stepIndex: 0,
      providerId: 'prov-alice',
      profileId: 'prof-alice',
      model: 'alice-secret-model',
      apiFormat: 'openai',
      status: 'ok',
      errorCategory: null,
      promptAssemblyMs: 5,
      firstEventMs: 50,
      firstEventKind: 'text',
      firstVisibleTextMs: 50,
      ttftMs: 50,
      reasoningMs: null,
      generationMs: 100,
      toolExecutionMs: null,
      totalDurationMs: 150,
      retryCount: 0,
      failoverCount: 0,
      inputTokens: 500,
      outputTokens: 50,
      reasoningTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      cacheReported: false,
      cacheHitRate: null,
      prefixStatus: 'cold-start',
      blockFingerprints: {},
      changedBlocks: [],
      attributionFacts: {},
      attributionHypotheses: [],
      hostVersion: '0.3.15',
      createdAtMs: now - 200,
    });

    upsertDiagnosticGrant(server.db, {
      agentId: 'main',
      grantedByUserId: admin.id,
      preset: 'perf_readonly',
      allowedScenarios: ['chat'],
      expiresInSec: 3600,
    });

    const res = await server.kernel.tools.execute(
      'main',
      admin.id,
      'DiagnoseLatencyAndCache',
      { range: '7d', limit: 10 },
      { scenario: 'chat' },
    );
    expect(res.isError).toBeUndefined();
    const out = res.output as ReturnType<typeof queryTurnDiagnostics> & { isolation: Record<string, unknown> };
    expect(out.totalSteps).toBe(2);
    expect(out.firstEvent.recorded).toBe(2);
    expect(out.firstEvent.coverage).toBe(1);
    expect(out.firstVisibleText.recorded).toBe(1);
    expect(out.firstVisibleText.coverage).toBe(0.5);
    expect(out.firstVisibleText.avgMs).toBe(140); // Missing null on step 2 MUST NOT pull avg down to 70!
    expect(out.cache.reportedCount).toBe(1);
    expect(out.cache.coverage).toBe(0.5);
    expect(out.cache.avgHitRate).toBe(0.75);
    expect(JSON.stringify(out)).not.toContain('sk-proj-supersecret');
    expect(JSON.stringify(out)).not.toContain('alice-secret-model');

    // Member HTTP /local/diagnostics/turns cannot access main bot (assertAgentAccess returns 404/403)
    const memDenied = await fetch(`${server.url}/local/diagnostics/turns?agentId=main`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect([403, 404]).toContain(memDenied.status);
  });

  it('records real demo turn diagnostics end-to-end with First event, first visible text, TTFT, and no prompt/secret leakage', async () => {
    const { server, admin } = await bootTestHost();
    const secretPrompt = 'Hello demo bot! Do not persist sk-test-prompt-secret-9999 in diagnostics.';
    const accepted = server.kernel.sendPrompt({
      agentId: 'main',
      userId: admin.id,
      prompt: secretPrompt,
      clientNonce: 'diag-s2-nonce-1',
    });
    expect(accepted.accepted).toBe(true);
    await server.kernel.drainAgent('main');

    const summary = queryTurnDiagnostics(server.db, {
      agentId: 'main',
      userId: admin.id,
      scenario: 'chat',
      limit: 10,
    });
    expect(summary.totalSteps).toBeGreaterThanOrEqual(1);
    const step = summary.steps[0]!;
    expect(step.turnId).toBeTruthy();
    expect(step.hostVersion).toBe(HOST_VERSION);
    expect(step.tokens.cacheReported).toBe(false);
    expect(step.tokens.cacheRead).toBeNull();
    expect(step.tokens.cacheHitRate).toBeNull();
    expect(step.scenario).toBe('chat');
    expect(step.stagesMs.firstEventMs).not.toBeNull();
    expect(step.stagesMs.firstVisibleTextMs).not.toBeNull();
    expect(step.stagesMs.ttftMs).not.toBeNull();
    expect(step.stagesMs.promptAssemblyMs).not.toBeNull();
    expect(step.stagesMs.totalDurationMs).not.toBeNull();
    expect(step.blockFingerprints).toHaveProperty('fullPrefixDigest');
    expect(step.attribution.facts).toHaveProperty('prefixStatus');
    expect(Array.isArray(step.attribution.hypotheses)).toBe(true);
    expect(JSON.stringify(summary)).not.toContain('Hello demo bot');
    expect(JSON.stringify(summary)).not.toContain('sk-test-prompt-secret-9999');
  });

  it('captures live unified hostVersion (preserving legacy NULL), explicit cacheRead=0 vs unreported, multi-step, error, and cancelled turns', async () => {
    const dir = makeTempDir('rokbot-diag-s2-live-');
    let reqCounter = 0;
    let mode: 'unreported' | 'zero_cache' | 'multi_step' | 'error' | 'cancel' = 'unreported';
    let cancelStreamReady: (() => void) | null = null;

    const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      reqCounter += 1;
      const enc = new TextEncoder();
      const sse = (events: unknown[]) =>
        new Response(
          enc.encode(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n'),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );

      if (mode === 'error') {
        return new Response(JSON.stringify({ error: { message: 'upstream model error' } }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (mode === 'cancel') {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              enc.encode(
                `data: ${JSON.stringify({
                  id: `cc-${reqCounter}`,
                  choices: [{ index: 0, delta: { content: 'Partial chunk ' } }],
                })}\n\n`,
              ),
            );
            cancelStreamReady?.();
            init?.signal?.addEventListener(
              'abort',
              () => {
                try {
                  controller.error(new DOMException('Aborted', 'AbortError'));
                } catch {
                  // already closed
                }
              },
              { once: true },
            );
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }

      if (mode === 'multi_step') {
        const bodyJson = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        const msgs = Array.isArray(bodyJson.messages) ? bodyJson.messages : [];
        const hasToolMsg = msgs.some((m: { role?: string }) => m.role === 'tool');
        if (!hasToolMsg) {
          return sse([
            {
              id: `cc-step0-${reqCounter}`,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'tc-list-att-1',
                        type: 'function',
                        function: { name: 'ListAttachments', arguments: '{}' },
                      },
                    ],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
              usage: {
                prompt_tokens: 180,
                completion_tokens: 18,
                prompt_tokens_details: { cached_tokens: 90 },
              },
            },
          ]);
        }
        return sse([
          {
            id: `cc-step1-${reqCounter}`,
            choices: [{ index: 0, delta: { content: 'Listed attachments cleanly.' }, finish_reason: 'stop' }],
            usage: {
              prompt_tokens: 240,
              completion_tokens: 12,
              prompt_tokens_details: { cached_tokens: 180 },
            },
          },
        ]);
      }

      if (mode === 'zero_cache') {
        return sse([
          {
            id: `cc-zero-${reqCounter}`,
            choices: [{ index: 0, delta: { content: 'Explicit zero cache read response.' }, finish_reason: 'stop' }],
            usage: {
              prompt_tokens: 150,
              completion_tokens: 16,
              prompt_tokens_details: { cached_tokens: 0 },
            },
          },
        ]);
      }

      // 'unreported'
      return sse([
        {
          id: `cc-unrep-${reqCounter}`,
          choices: [{ index: 0, delta: { content: 'Cache unreported response.' }, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 14,
          },
        },
      ]);
    }) as typeof fetch;

    const server: HostServer = createHostServer({
      dataDir: dir,
      port: 0,
      forceDemoLlm: false,
      fetchImpl: fakeFetch,
      boxMode: 'none',
    });
    await server.start(false);
    cleanups.push(() => server.stop());

    const admin = server.auth.setupFirstRun({
      username: 'admin',
      displayName: 'Admin',
      password: 'admin-password-123',
    });
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [
          {
            id: 'p-live',
            name: 'LiveSSEProvider',
            apiFormat: 'openai',
            baseUrl: 'https://llm.example.test/v1',
            apiKey: 'sk-live-test',
          },
        ],
        profiles: [{ id: 'm-live', name: 'LiveModel', providerId: 'p-live', model: 'gpt-live' }],
        defaultRoute: { profileId: 'm-live', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
    server.router.reloadFromDb();

    // Insert a legacy row with NULL host_version; verify queries preserve null without forging HOST_VERSION
    recordTurnDiagnostic(server.db, {
      turnId: 'legacy-null-turn',
      requestId: 'legacy-null-req',
      agentId: 'main',
      botId: 'main',
      userId: admin.id,
      scenario: 'chat',
      stepIndex: 0,
      providerId: 'p-live',
      profileId: 'm-live',
      model: 'gpt-live',
      apiFormat: 'openai',
      status: 'ok',
      errorCategory: null,
      promptAssemblyMs: 10,
      firstEventMs: 30,
      firstEventKind: 'text',
      firstVisibleTextMs: 30,
      ttftMs: 30,
      reasoningMs: null,
      generationMs: 50,
      toolExecutionMs: null,
      totalDurationMs: 80,
      retryCount: 0,
      failoverCount: 0,
      inputTokens: 100,
      outputTokens: 20,
      reasoningTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      cacheReported: null,
      cacheHitRate: null,
      prefixStatus: 'cold-start',
      blockFingerprints: {},
      changedBlocks: [],
      attributionFacts: {},
      attributionHypotheses: [],
      hostVersion: null,
      createdAtMs: Date.now() - 60_000,
    });

    // 1. Unreported cacheRead
    mode = 'unreported';
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Turn unreported cache', clientNonce: 'n-unrep' });
    await server.kernel.drainAgent('main');

    // 2. Explicit cacheRead = 0
    mode = 'zero_cache';
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Turn explicit zero cache', clientNonce: 'n-zero' });
    await server.kernel.drainAgent('main');

    // 3. Multi-step (tool call + visible reply)
    mode = 'multi_step';
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'List attachments multi step', clientNonce: 'n-multi' });
    await server.kernel.drainAgent('main');

    // 4. Error turn (HTTP 500)
    mode = 'error';
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Trigger 500 error', clientNonce: 'n-err' });
    await server.kernel.drainAgent('main');

    // 5. Cancelled turn
    mode = 'cancel';
    const streamStarted = new Promise<void>((resolve) => {
      cancelStreamReady = resolve;
    });
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Stream then cancel', clientNonce: 'n-cancel' });
    await streamStarted;
    server.kernel.interruptAgentRun('main');
    await server.kernel.drainAgent('main');

    const res = queryTurnDiagnostics(server.db, { agentId: 'main', userId: admin.id, limit: 50 });
    const legacyStep = res.steps.find((s) => s.turnId === 'legacy-null-turn');
    expect(legacyStep).toBeDefined();
    expect(legacyStep!.hostVersion).toBeNull();

    const liveSteps = res.steps.filter((s) => s.turnId !== 'legacy-null-turn');
    expect(liveSteps.length).toBeGreaterThanOrEqual(6);
    for (const s of liveSteps) {
      expect(s.hostVersion).toBe(HOST_VERSION);
    }

    // Verify unreported vs explicit zero cacheRead distinction
    const unrepStep = liveSteps.find((s) => s.status === 'ok' && s.tokens.cacheReported === false);
    expect(unrepStep).toBeDefined();
    expect(unrepStep!.tokens.cacheRead).toBeNull();
    expect(unrepStep!.tokens.cacheHitRate).toBeNull();

    const zeroCacheStep = liveSteps.find((s) => s.status === 'ok' && s.tokens.cacheReported === true && s.tokens.cacheRead === 0);
    expect(zeroCacheStep).toBeDefined();
    expect(zeroCacheStep!.tokens.cacheHitRate).toBe(0);

    // Verify multi-step group (at least 2 steps sharing same turnId, with step 0 toolExecutionMs != null)
    const multiStepsByTurn = new Map<string, typeof liveSteps>();
    for (const s of liveSteps) {
      if (s.status !== 'ok') continue;
      const arr = multiStepsByTurn.get(s.turnId) ?? [];
      arr.push(s);
      multiStepsByTurn.set(s.turnId, arr);
    }
    const multiTurnGroup = [...multiStepsByTurn.values()].find((arr) => arr.length >= 2);
    expect(multiTurnGroup).toBeDefined();
    const step0 = multiTurnGroup!.find((s) => s.stepIndex === 0)!;
    const step1 = multiTurnGroup!.find((s) => s.stepIndex === 1)!;
    expect(step0.stagesMs.toolExecutionMs).not.toBeNull();
    expect(step1.stagesMs.firstVisibleTextMs).not.toBeNull();

    // Verify error & cancelled steps recorded cleanly with unified hostVersion
    const errStep = liveSteps.find((s) => s.status === 'error');
    expect(errStep).toBeDefined();
    expect(errStep!.errorCategory).toBeTruthy();
    expect(errStep!.hostVersion).toBe(HOST_VERSION);

    const cancelledStep = liveSteps.find((s) => s.status === 'cancelled');
    expect(cancelledStep).toBeDefined();
    expect(cancelledStep!.hostVersion).toBe(HOST_VERSION);
  });

  it('distinguishes write-only cache from read-reported, rejects non-positive denominators, and computes token-weighted hit rates without dilution', async () => {
    const dir = makeTempDir('rokbot-diag-s2-cache-rw-');
    let stepMode: 'write_only' | 'zero_input' | 'read_zero' | 'read_high' = 'write_only';

    const fakeFetch = (async () => {
      const enc = new TextEncoder();
      const payload =
        stepMode === 'write_only'
          ? {
              prompt_tokens: 2000,
              completion_tokens: 20,
              prompt_tokens_details: { cache_write_tokens: 1800 },
            }
          : stepMode === 'zero_input'
            ? {
                prompt_tokens: 0,
                completion_tokens: 10,
                prompt_tokens_details: { cached_tokens: 0 },
              }
            : stepMode === 'read_zero'
              ? {
                  prompt_tokens: 100,
                  completion_tokens: 15,
                  prompt_tokens_details: { cached_tokens: 0 },
                }
              : {
                  prompt_tokens: 900,
                  completion_tokens: 15,
                  prompt_tokens_details: { cached_tokens: 900 },
                };

      const body =
        `data: ${JSON.stringify({
          id: `cc-${stepMode}`,
          choices: [{ index: 0, delta: { content: `Resp ${stepMode}` }, finish_reason: 'stop' }],
          usage: payload,
        })}\n\n` + 'data: [DONE]\n\n';
      return new Response(enc.encode(body), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as typeof fetch;

    const server: HostServer = createHostServer({
      dataDir: dir,
      port: 0,
      forceDemoLlm: false,
      fetchImpl: fakeFetch,
      boxMode: 'none',
    });
    await server.start(false);
    cleanups.push(() => server.stop());

    const admin = server.auth.setupFirstRun({
      username: 'admin',
      displayName: 'Admin',
      password: 'admin-password-123',
    });
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [
          {
            id: 'p-rw',
            name: 'RWProvider',
            apiFormat: 'openai',
            baseUrl: 'https://llm.example.test/v1',
            apiKey: 'sk-rw-test',
          },
        ],
        profiles: [{ id: 'm-rw', name: 'RWModel', providerId: 'p-rw', model: 'gpt-rw' }],
        defaultRoute: { profileId: 'm-rw', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
    server.router.reloadFromDb();

    // 1. Live write-only SSE turn (prompt_tokens_details.cache_write_tokens=1800, no cached_tokens)
    stepMode = 'write_only';
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Write-only warm step 1', clientNonce: 'rw-1' });
    await server.kernel.drainAgent('main');
    // Second write-only follow-up must NOT claim provider-evicted-or-cold
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Write-only warm step 2', clientNonce: 'rw-2' });
    await server.kernel.drainAgent('main');

    // 2. Non-positive denominator SSE (prompt_tokens=0, cached_tokens=0)
    stepMode = 'zero_input';
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Zero input denominator step', clientNonce: 'rw-3' });
    await server.kernel.drainAgent('main');

    // 3. Explicit read=0 with small input=100 (hitRate=0.0)
    stepMode = 'read_zero';
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Read zero small step', clientNonce: 'rw-4' });
    await server.kernel.drainAgent('main');

    // 4. High read=900 with large input=900 (hitRate=1.0)
    stepMode = 'read_high';
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Read high large step', clientNonce: 'rw-5' });
    await server.kernel.drainAgent('main');

    // Plus a completely unreported step in DB (input=4000, no read/write)
    recordTurnDiagnostic(server.db, {
      turnId: 'turn-unreported-mix',
      requestId: 'req-unreported-mix',
      agentId: 'main',
      botId: 'main',
      userId: admin.id,
      scenario: 'chat',
      stepIndex: 0,
      providerId: 'p-rw',
      profileId: 'm-rw',
      model: 'gpt-rw',
      apiFormat: 'openai',
      status: 'ok',
      errorCategory: null,
      promptAssemblyMs: 5,
      firstEventMs: 30,
      firstEventKind: 'text',
      firstVisibleTextMs: 35,
      ttftMs: 35,
      reasoningMs: null,
      generationMs: 60,
      toolExecutionMs: null,
      totalDurationMs: 95,
      retryCount: 0,
      failoverCount: 0,
      inputTokens: 4000,
      outputTokens: 30,
      reasoningTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      cacheReported: false,
      cacheReadReported: false,
      cacheWriteReported: false,
      cacheHitRate: null,
      prefixStatus: 'warm-append',
      blockFingerprints: {},
      changedBlocks: [],
      attributionFacts: {},
      attributionHypotheses: [],
      hostVersion: HOST_VERSION,
      createdAtMs: Date.now(),
    });

    const diag = queryTurnDiagnostics(server.db, { agentId: 'main', userId: admin.id, limit: 20 });
    expect(diag.totalSteps).toBe(6);

    // Inspect write-only live steps: cacheWrite preserved, cacheRead null, hitRate null (NOT 0!)
    const writeOnlySteps = diag.steps.filter(
      (s) => s.tokens.cacheWriteReported === true && s.tokens.cacheReadReported === false,
    );
    expect(writeOnlySteps.length).toBe(2);
    for (const ws of writeOnlySteps) {
      expect(ws.tokens.cacheWrite).toBe(1800);
      expect(ws.tokens.cacheRead).toBeNull();
      expect(ws.tokens.cacheReported).toBe(false);
      expect(ws.tokens.cacheHitRate).toBeNull();
      expect((ws.attribution.facts as { cacheBreakReason?: unknown }).cacheBreakReason).not.toBe('provider-evicted-or-cold');
    }
    // Second write-only step (warm-append) explicitly attributes unreported read
    const warmWriteOnly = writeOnlySteps.find((s) => s.prefixStatus === 'warm-append');
    if (warmWriteOnly) {
      expect(warmWriteOnly.attribution.hypotheses.map((h) => h.code)).toContain('provider_cache_metrics_unreported');
    }

    // Zero-input step keeps cacheReadReported=true, cacheRead=0, hitRate=null (non-positive denominator)
    const zeroInputStep = diag.steps.find(
      (s) => s.tokens.cacheReadReported === true && s.tokens.input === 0,
    );
    expect(zeroInputStep).toBeDefined();
    expect(zeroInputStep!.tokens.cacheRead).toBe(0);
    expect(zeroInputStep!.tokens.cacheHitRate).toBeNull();

    // Mixed weighted cache aggregation:
    // Total 6 steps: 3 read-reported (zero_input, read_zero, read_high), 2 write-reported (2 write_only),
    // only 2 steps have valid read + positive denominator (100 input / 0 read, 900 input / 900 read)
    expect(diag.cache.readReportedCount).toBe(3);
    expect(diag.cache.writeReportedCount).toBe(2);
    expect(diag.cache.hitRateSampleCount).toBe(2);
    expect(diag.cache.totalCacheWriteTokens).toBe(3600);
    expect(diag.cache.totalCacheReadTokens).toBe(900);
    expect(diag.cache.totalReadReportedInputTokens).toBe(1000);
    // Token-weighted hit rate = 900 / 1000 = 0.9 (neither unweighted 0.5 nor diluted 900 / 9000 = 0.1!)
    expect(diag.cache.weightedHitRate).toBe(0.9);
    expect(diag.cache.avgHitRate).toBe(0.9);
    expect(diag.cache.stepAvgHitRate).toBe(0.5);
  });
});
