import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startMockLlmServer, type MockLlmServerHandle } from '../benchmarks/mock-llm-server.js';
import { autoCompactionThreshold } from '../src/kernel/compaction.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('automatic context policy', () => {
  const agentId = 'main';
  let dir: string;
  let server: HostServer;
  let model: MockLlmServerHandle;
  let userId: string;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-context-policy-'));
    model = await startMockLlmServer();
    server = createHostServer({
      dataDir: dir, port: 0, host: '127.0.0.1', forceDemoLlm: false,
      boxMode: 'host', hostBoxWorkspaceDir: path.join(dir, 'workspace'),
    });
    userId = server.auth.setupFirstRun({ password: 'test-password' }).id;
    await server.start(false);
    // Exceed the checkpoint controller's retained tail of 16 entries.
    for (let i = 0; i < 24; i++) {
      server.db.appendTranscriptEntry(agentId, {
        kind: 'message', id: 'history-' + i, role: i % 2 === 0 ? 'user' : 'assistant',
        content: 'Earlier message ' + i, timestampMs: Date.now(),
      });
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await server.stop();
    await model.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function configure(summaryThresholdTokens: number, contextMode?: 'auto' | 'manual', forceFallback = false) {
    const local = { name: 'Local', apiFormat: 'openai' as const, baseUrl: model.url, apiKey: 'test-only' };
    server.db.saveModelConfig({
      version: 1,
      providers: [
        { ...local, id: 'local', enabled: !forceFallback,
          ...(summaryThresholdTokens === 0 ? { modelSummaryThresholds: { 'main-model': 10 } } : {}) },
        { ...local, id: 'other' },
      ],
      profiles: [
        { id: 'primary', name: 'Primary', providerId: 'local', model: 'main-model', contextWindowTokens: 128_000,
          summaryThresholdTokens, ...(contextMode ? { contextMode } : {}) },
        { id: 'fallback', name: 'Fallback', providerId: 'other', model: 'other-model', contextWindowTokens: 128_000,
          summaryThresholdTokens: 1, contextMode: 'auto' as const },
      ],
      defaultRoute: { profileId: 'primary', effort: 'default', fallbacks: [{ profileId: 'fallback', effort: 'default' }] },
      botRoutes: {}, botVoiceRoutes: {}, scenarioRoutes: {},
    });
    server.router.reloadFromDb();
  }

  it.each([
    { threshold: 1, mode: 'manual' as const, fallback: false },
    { threshold: 0, mode: 'auto' as const, fallback: true },
  ])('skips speculative, post-turn and idle work but allows explicit compaction for %j', async ({ threshold, mode, fallback }) => {
    configure(threshold, mode, fallback);
    const { db, kernel, router } = server;
    const candidates = router.resolveCandidates(agentId);
    expect(candidates[0]?.profileId).toBe(fallback ? 'fallback' : 'primary');
    expect(candidates.map(autoCompactionThreshold)).toEqual(fallback ? [0] : [0, 0]);
    // The original threshold stays available for later profile edits.
    expect(candidates[0]?.summaryThresholdTokens).toBe(fallback ? 1 : threshold);
    db.setHostSettings(userId, 'admin', { localToolPermission: 'always' });
    server.connectors.setBotToolPermissions(agentId, { connectors: { box: 'allow' }, tools: { box_list_files: 'allow' } });
    model.setScript((_body, i) => i === 0
      ? { toolCalls: [{ id: 'list', name: 'box_list_files', arguments: { path: '.' } }] }
      : { text: 'Done.' });
    const flush = vi.spyOn(kernel.memoryExtractor, 'flushBeforeCompaction');
    const summarize = vi.spyOn(kernel.summarizer, 'maybeStartBackgroundSummarization');
    const checkpoint = vi.spyOn(kernel.compactor, 'compactIfNeededAsync');
    kernel.sendPrompt({ agentId, userId, prompt: 'List the workspace', clientNonce: 'list-files' });
    await kernel.drainAgent(agentId);
    expect(model.tracker.records).toHaveLength(2);
    expect(db.getTranscriptTail(agentId).entries).toContainEqual(expect.objectContaining({
      kind: 'tool-result', toolCallId: 'list', isError: false,
    }));
    kernel.idleCompaction.markActivity(agentId, 150_000, Date.now() - 2 * 60 * 60_000);
    expect(await kernel.idleCompaction.tick()).toEqual([]);
    expect(flush).not.toHaveBeenCalled();
    expect(summarize).not.toHaveBeenCalled();
    expect(checkpoint).not.toHaveBeenCalled();
    expect(db.getLatestActiveCompaction(agentId)).toBeNull();
    expect(kernel.inspectContext(agentId).compaction.thresholdTokens).toBe(0);

    expect(await kernel.compactContext(agentId)).toMatchObject({ ok: true, compacted: true });
    expect(flush).toHaveBeenCalledOnce();
    expect(db.getLatestActiveCompaction(agentId)).not.toBeNull();
  });

  it('a profile threshold of 0 without an explicit mode inherits instead of disabling compaction', () => {
    // At resolution time a mode-less profile is `inherit`: it follows the global default, or here
    // the provider per-model threshold (10). The legacy "0 disables" intent is kept by the startup
    // migration to `manual` instead (legacy-contextmode-migration.test.ts); this helper writes the
    // config after startup, so no migration runs here.
    configure(0);
    const [primary] = server.router.resolveCandidates(agentId);
    expect(primary?.summaryThresholdTokens).toBe(10);
    expect(autoCompactionThreshold(primary)).toBe(10);
  });

  it('rejects zero in both controller paths and still checkpoints an enabled threshold', async () => {
    const { kernel, db } = server;
    const params = { agentId, ownerUserId: userId, estimatedTokens: 150_000, summaryThresholdTokens: 0 };
    expect(kernel.compactor.compactIfNeeded(params).compacted).toBe(false);
    expect((await kernel.compactor.compactIfNeededAsync(params)).compacted).toBe(false);
    expect(db.getLatestActiveCompaction(agentId)).toBeNull();

    configure(1, 'auto');
    model.setScript(() => ({ text: 'Done.' }));
    kernel.sendPrompt({ agentId, userId, prompt: 'Summarize the notes.', clientNonce: 'auto' });
    await kernel.drainAgent(agentId);
    expect(db.getLatestActiveCompaction(agentId)).not.toBeNull();
  });

  it('preserves a disabled threshold when the context window changes', () => {
    configure(0, 'manual');
    const { router } = server;
    const { profile } = router.updateProfileQuick('primary', { contextWindowTokens: 200_000 });
    expect(profile.summaryThresholdTokens).toBe(0);
    expect(router.resolveCandidates(agentId).map(autoCompactionThreshold)).toEqual([0, 0]);
  });

  it('does not summarize an over-limit request in manual mode', async () => {
    configure(1, 'manual');
    model.setScript(() => ({
      httpStatus: 400,
      errorBody: { error: { message: 'prompt is too long: 140000 tokens > 128000 maximum', code: 'context_length_exceeded' } },
    }));
    const { kernel, db } = server;
    const summarize = vi.spyOn(kernel.summarizer, 'summarizeNow');
    kernel.sendPrompt({ agentId, userId, prompt: 'Continue.', clientNonce: 'limit' });
    await kernel.drainAgent(agentId);
    expect(summarize).not.toHaveBeenCalled();
    expect(db.getLatestActiveCompaction(agentId)).toBeNull();
    expect(db.getTranscriptTail(agentId).entries).toContainEqual(expect.objectContaining({
      kind: 'turn-ended', status: 'error',
    }));
  });
});
