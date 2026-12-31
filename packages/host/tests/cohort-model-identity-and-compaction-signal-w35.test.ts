import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelRoutingConfig } from '@rokbot/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { AutoCompactionController } from '../src/kernel/compaction.js';
import { SummarizationOrchestrator } from '../src/kernel/engine/summarization-orchestrator.js';
import { buildCohortSections } from '../src/kernel/prompt/cohort.js';
import { systemPromptMessage } from '../src/kernel/prompt/sections.js';
import { splitCrossTaskPrompt } from '../src/kernel/prompt-assembler.js';
import { extractStaticSystemPrompt } from '../src/kernel/providers/canonical-json.js';
import { ModelRouter } from '../src/kernel/router.js';
import { runTurn } from '../src/kernel/turn-execution.js';
import { TurnLifecycle } from '../src/kernel/turn-lifecycle.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeTempDbWithAgents(agentIds: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w35-'));
  const db = new HostDatabase(dir);
  const now = Date.now();
  db.db
    .prepare(
      "INSERT INTO users (id, username, display_name, password_hash, role, created_at_ms, updated_at_ms) VALUES ('u1', 'u1', 'User 1', 'hash', 'admin', ?, ?)",
    )
    .run(now, now);
  for (const agentId of agentIds) {
    db.db
      .prepare(
        "INSERT INTO agents (id, name, owner_user_id, is_group, created_at_ms, updated_at_ms) VALUES (?, ?, 'u1', 0, ?, ?)",
      )
      .run(agentId, agentId === 'main' ? 'Main Bot' : 'DeepSeek Bot', now, now);
  }
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db, bus: new EventBus(db) };
}

function appendChat(db: HostDatabase, agentId: string, count: number) {
  for (let i = 1; i <= count; i++) {
    db.appendTranscriptEntry(agentId, {
      kind: 'message',
      id: `${agentId}-m-${i}`,
      role: i % 2 === 1 ? 'user' : 'assistant',
      content: `message ${i} content payload`,
      timestampMs: 1_700_000_000_000 + i * 1000,
    });
  }
}

describe('Wave 35: cohort model_identity KV-cache sharing & abort-aware post-turn compaction', () => {
  it('keeps cohort sections and prefix before Bot profile byte-identical across bots with different botRoutes and vision profiles', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w35-cohort-'));
    const server: HostServer = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: false });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const now = Date.now();
    server.db.insertAgent({
      id: 'bot-ds',
      ownerUserId: admin.id,
      name: 'DeepSeek Analyst',
      title: 'Text Analyst',
      description: 'Uses text-only botRoutes override',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 1,
      avatarShape: 'circle',
      avatarColor: 'green',
      isActive: false,
      isRunning: false,
      isComposingMessage: false,
      hasUnread: false,
      unreadCount: 0,
      lastViewedAtMs: 0,
      lastActivityAtMs: 0,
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

    const baseConfig: ModelRoutingConfig = {
      version: 1,
      providers: [
        {
          id: 'prov-ant',
          name: 'Anthropic',
          apiFormat: 'anthropic',
          baseUrl: 'https://api.anthropic.com',
          apiKey: 'sk-ant',
          enabled: true,
        },
        {
          id: 'prov-ds',
          name: 'DeepSeek',
          apiFormat: 'openai',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'sk-ds',
          enabled: true,
        },
      ],
      profiles: [
        { id: 'prof-vision', name: 'Claude Sonnet', providerId: 'prov-ant', model: 'claude-sonnet-4-6' },
        { id: 'prof-text', name: 'DeepSeek Chat', providerId: 'prov-ds', model: 'deepseek-chat' },
      ],
      defaultRoute: { profileId: 'prof-vision', effort: 'default', fallbacks: [{ profileId: 'prof-text' }] },
      botRoutes: {
        'bot-ds': { profileId: 'prof-text', effort: 'default', fallbacks: [] },
      },
      scenarioRoutes: {
        automation: { profileId: 'prof-text', effort: 'default', fallbacks: [] },
      },
      botVoiceRoutes: {},
    };
    server.db.saveModelConfig(baseConfig);

    const mainAgent = server.db.getAgentRecord('main')!;
    const dsAgent = server.db.getAgentRecord('bot-ds')!;
    const basePrompt = server.kernel.prompts.settingsStore.getActiveBasePrompt('parent');

    const cohortMain = buildCohortSections(
      server.db,
      {
        role: 'parent',
        locale: 'en',
        speaker: mainAgent,
        conversation: mainAgent,
        userId: admin.id,
        boxMode: 'host',
        boxWorkspaceRoot: '/tmp/ws-main',
      },
      basePrompt,
    );
    const cohortDs = buildCohortSections(
      server.db,
      {
        role: 'parent',
        locale: 'en',
        speaker: dsAgent,
        conversation: dsAgent,
        userId: admin.id,
        boxMode: 'host',
        boxWorkspaceRoot: '/tmp/ws-ds',
      },
      basePrompt,
    );

    // 1. Cohort sections must be 100% byte-identical across bots with different routes & vision capabilities.
    expect(cohortDs.sections).toEqual(cohortMain.sections);
    const cohortIdentity = cohortMain.sections.find((s) => s.key === 'model_identity')!.content;
    expect(cohortIdentity).toContain('Model configuration: default chat model `claude-sonnet-4-6` (Anthropic).');
    expect(cohortIdentity).toContain('fall back to `deepseek-chat` (DeepSeek).');
    expect(cohortIdentity).not.toContain('own route');
    expect(cohortIdentity).not.toContain("This bot's configured route");
    expect(cohortIdentity).not.toContain('Native multimodal vision');
    expect(cohortIdentity).not.toContain('scenario route');

    // 2. Assembled prompts keep per-bot override & vision in bot tier, and scenario override after bot.sections.
    const assembledMain = server.kernel.prompts.assemble({
      role: 'parent',
      locale: 'en',
      speaker: mainAgent,
      conversation: mainAgent,
      userId: admin.id,
      boxMode: 'host',
      boxWorkspaceRoot: '/tmp/ws-main',
      modelSupportsVision: true,
    });
    const assembledDs = server.kernel.prompts.assemble({
      role: 'parent',
      locale: 'en',
      speaker: dsAgent,
      conversation: dsAgent,
      userId: admin.id,
      boxMode: 'host',
      boxWorkspaceRoot: '/tmp/ws-ds',
      modelSupportsVision: false,
    });

    const splitMain = splitCrossTaskPrompt(assembledMain, { boxMode: 'host' });
    const splitDs = splitCrossTaskPrompt(assembledDs, { boxMode: 'host' });
    const sysMain = systemPromptMessage(assembledMain, splitMain.staticPrompt);
    const sysDs = systemPromptMessage(assembledDs, splitDs.staticPrompt);

    expect(extractStaticSystemPrompt([sysMain])).toBe(extractStaticSystemPrompt([sysDs]));

    const dsBotIdentity = assembledDs.sections.find((s) => s.key === 'bot_model_identity');
    expect(dsBotIdentity?.tier).toBe('bot');
    expect(dsBotIdentity?.content).toContain("This bot's configured route uses `deepseek-chat` (DeepSeek).");
    expect(dsBotIdentity?.content).not.toContain('Native multimodal vision');

    const mainBotIdentity = assembledMain.sections.find((s) => s.key === 'bot_model_identity');
    expect(mainBotIdentity?.tier).toBe('bot');
    expect(mainBotIdentity?.content).toContain('Native multimodal vision');
    expect(mainBotIdentity?.content).not.toContain("This bot's configured route");

    // 3. Mutating bot-ds's botRoutes must NOT change main's cohort prefix or staticPrompt.
    server.db.saveModelConfig({
      ...baseConfig,
      profiles: [
        ...baseConfig.profiles,
        { id: 'prof-extra', name: 'Extra', providerId: 'prov-ds', model: 'deepseek-reasoner' },
      ],
      botRoutes: {
        'bot-ds': { profileId: 'prof-extra', effort: 'default', fallbacks: [] },
      },
    });
    const assembledMainAfter = server.kernel.prompts.assemble({
      role: 'parent',
      locale: 'en',
      speaker: mainAgent,
      conversation: mainAgent,
      userId: admin.id,
      boxMode: 'host',
      boxWorkspaceRoot: '/tmp/ws-main',
      modelSupportsVision: true,
    });
    expect(assembledMainAfter.staticDigest).toBe(assembledMain.staticDigest);
    expect(assembledMainAfter.prompt).toBe(assembledMain.prompt);

    // 4. Scenario override appears in conversation tier after bot.sections so bot prefix stays warm.
    const assembledMainAuto = server.kernel.prompts.assemble({
      role: 'parent',
      locale: 'en',
      speaker: mainAgent,
      conversation: mainAgent,
      userId: admin.id,
      boxMode: 'host',
      boxWorkspaceRoot: '/tmp/ws-main',
      modelSupportsVision: true,
      scenario: 'automation',
    });
    const scenarioSecIdx = assembledMainAuto.sections.findIndex((s) => s.key === 'scenario_model_identity');
    const profileSecIdx = assembledMainAuto.sections.findIndex((s) => s.key === 'profile');
    const botIdentityIdx = assembledMainAuto.sections.findIndex((s) => s.key === 'bot_model_identity');
    expect(scenarioSecIdx).toBeGreaterThan(botIdentityIdx);
    expect(botIdentityIdx).toBeGreaterThan(profileSecIdx);
    expect(assembledMainAuto.sections[scenarioSecIdx]!.tier).toBe('conversation');
    expect(assembledMainAuto.sections[scenarioSecIdx]!.content).toContain(
      'configured "automation" scenario route using `deepseek-chat` (DeepSeek)',
    );
  });

  it('aborts compactIfNeededAsync cleanly on pre-aborted and mid-flight AbortSignal without persisting checkpoints', async () => {
    const { db, bus } = makeTempDbWithAgents(['ag-abort']);
    appendChat(db, 'ag-abort', 24);
    const summarizer = new SummarizationOrchestrator();
    const controller = new AutoCompactionController(db, bus, summarizer);

    // 1. Pre-aborted signal returns immediately without invoking streamSummaryFn.
    const preAc = new AbortController();
    preAc.abort();
    const preStream = vi.fn(async () => 'Should not run');
    const preRes = await controller.compactIfNeededAsync({
      agentId: 'ag-abort',
      ownerUserId: 'u1',
      estimatedTokens: 150_000,
      summaryThresholdTokens: 96_000,
      useLlm: true,
      signal: preAc.signal,
      streamSummaryFn: preStream,
    });
    expect(preRes.compacted).toBe(false);
    expect(preStream).not.toHaveBeenCalled();

    // 2. Mid-flight abort during blocking streamSummaryFn resolves cleanly and writes no checkpoint.
    const midAc = new AbortController();
    let seenSignal: AbortSignal | undefined;
    let markStarted!: () => void;
    const started = new Promise<void>((r) => {
      markStarted = r;
    });
    const blockingStream = vi.fn((p: { signal: AbortSignal }) => {
      seenSignal = p.signal;
      markStarted();
      return new Promise<string>((_resolve, reject) => {
        p.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
    });

    const compactPromise = controller.compactIfNeededAsync({
      agentId: 'ag-abort',
      ownerUserId: 'u1',
      estimatedTokens: 150_000,
      summaryThresholdTokens: 96_000,
      useLlm: true,
      signal: midAc.signal,
      streamSummaryFn: blockingStream,
    });
    await started;
    expect(seenSignal?.aborted).toBe(false);
    midAc.abort();

    const midRes = await compactPromise;
    expect(midRes.compacted).toBe(false);
    expect(seenSignal?.aborted).toBe(true);
    const checkpoints = db
      .getTranscriptTail('ag-abort', undefined, 100)
      .entries.filter((e) => e.kind === 'context-compaction');
    expect(checkpoints).toHaveLength(0);
  });

  it('aborts blocking post-turn compaction immediately on turns.interrupt(agentId) so queued turns do not stall', async () => {
    const { db, bus } = makeTempDbWithAgents(['main']);
    appendChat(db, 'main', 24);
    const conv = db.getAgentRecord('main')!;
    const router = new ModelRouter(db, { forceDemo: true });
    const turns = new TurnLifecycle();
    const summarizer = new SummarizationOrchestrator();
    const compactor = new AutoCompactionController(db, bus, summarizer);

    const events: string[] = [];
    let summarySignal: AbortSignal | undefined;
    let markCompactionStarted!: () => void;
    const compactionStarted = new Promise<void>((r) => {
      markCompactionStarted = r;
    });

    const lastObservedContext = new Map<string, { inputTokens: number; summaryThresholdTokens?: number }>([
      ['main', { inputTokens: 150_000 }],
    ]);

    const turn1Promise = turns.enqueue(
      conv.id,
      (turn) =>
        runTurn(
          {
            db,
            bus,
            router,
            turns,
            pendingWorkLedger: {
              shuttingDown: false,
              beginTurn: () => 'pw-1',
              requestIdFor: () => 'req-1',
              endTurn: () => {},
            } as never,
            onboardingInFlight: new Set(),
            groupTurns: {} as never,
            results: { hasActiveEntry: () => true } as never,
            lastObservedContext: lastObservedContext as never,
            compactor,
            memoryExtractor: {
              flushBeforeCompaction: async (_id: string, opts?: { signal?: AbortSignal }) => {
                events.push('flush:start');
                await new Promise<void>((resolve) => {
                  if (opts?.signal?.aborted) return resolve();
                  opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
                });
                events.push('flush:aborted');
              },
            } as never,
            summaries: {
              streamSummaryText: (p: { signal: AbortSignal }) => {
                events.push('summary:start');
                summarySignal = p.signal;
                markCompactionStarted();
                // Even if the stream never resolves on its own, TurnLifecycle interrupt must unblock compaction.
                return new Promise<string>(() => {});
              },
            } as never,
            runBotLoop: async () => {
              events.push('loop:done');
              return { input: 150_000, output: 80 };
            },
            isAgentAlive: () => true,
            isAgentGoneForeignKeyError: () => false,
            syncActiveProgress: () => null,
            emitWebhookEvent: () => {},
            inspectContext: () => ({ usedTokens: 150_000 }),
            isDemoLlmMode: () => false,
            buildWarmCompactionPrefix: () => undefined,
            invalidateSentPrefixState: () => {
              events.push('invalidatePrefix');
            },
          },
          turn,
          conv.id,
          'u1',
          'hello',
        ),
      () => {},
    );

    await compactionStarted;
    expect(summarySignal?.aborted).toBe(false);
    expect(events).toContain('loop:done');

    // Interrupting while turn1 is blocked in post-turn compaction aborts turn.signal immediately
    // so a newly submitted follow-up turn runs right away without stalling behind LLM compaction.
    turns.interrupt(conv.id);
    const turn2Promise = turns.enqueue(
      conv.id,
      async () => {
        events.push('turn2:start');
      },
      () => {},
    );
    await Promise.all([turn1Promise, turn2Promise]);

    expect(summarySignal?.aborted).toBe(true);
    expect(events).toContain('flush:aborted');
    expect(events).toContain('turn2:start');
    expect(events.indexOf('flush:aborted')).toBeLessThan(events.indexOf('turn2:start'));
    expect(events).not.toContain('invalidatePrefix');
    const checkpoints = db
      .getTranscriptTail(conv.id, undefined, 100)
      .entries.filter((e) => e.kind === 'context-compaction');
    expect(checkpoints).toHaveLength(0);
  });
});
