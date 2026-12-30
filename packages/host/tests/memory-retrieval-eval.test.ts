import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { selectBenchCases } from '../benchmarks/cases/index.js';
import { HostBenchClient } from '../benchmarks/host-driver.js';
import { startMockLlmServer } from '../benchmarks/mock-llm-server.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('memory-retrieval-quality-recall benchmark case', () => {
  it('registers in the full suite and verifies bilingual recall, replace, archive exclusion, and negative probe', async () => {
    const cases = selectBenchCases({ suite: 'full', filter: 'memory-retrieval-quality-recall' });
    expect(cases).toHaveLength(1);
    const spec = cases[0]!;
    expect(spec.dimension).toBe('task_completion');
    expect(spec.suite).toBe('full');
    expect(spec.fixture).toBe('empty');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-mem-eval-'));
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-mem-eval-ws-'));
    const mock = await startMockLlmServer();
    const server: HostServer = createHostServer({
      dataDir: dir,
      port: 0,
      host: '127.0.0.1',
      forceDemoLlm: false,
      boxMode: 'host',
      hostBoxWorkspaceDir: ws,
      hostBoxGuiEnabled: false,
    });
    await server.start(false);
    server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });

    const client = new HostBenchClient(server.url, 'password123');
    cleanups.push(async () => {
      await client.close();
      await server.stop();
      await mock.close();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(ws, { recursive: true, force: true });
    });

    await client.init();
    const modelConfig = {
      version: 1 as const,
      providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai' as const, baseUrl: mock.url, apiKey: 'sk-mem-eval-123456' }],
      profiles: [{ id: 'prof-mock', name: 'BenchGPT', providerId: 'p-mock', model: 'bench-gpt', contextWindowTokens: 128_000 }],
      defaultRoute: { profileId: 'prof-mock', effort: 'default' as const, fallbacks: [] },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    };
    await client.configureModel(modelConfig);
    await client.disableBackgroundMemory();
    await client.connectSse();

    const agentId = await client.createAgent({ name: 'MemEvalBot', workspaceDir: ws });
    const ctx = {
      client,
      cliPath: null,
      tier: 'deterministic' as const,
      agentId,
      workspaceDir: ws,
      dataDir: dir,
      hostUrl: server.url,
      configuredModel: 'bench-gpt',
      configuredSecretNeedles: [],
      mockPrimaryUrl: mock.url,
      mockFallbackUrl: mock.url,
      setMockScript: (h: Parameters<typeof mock.setScript>[0]) => mock.setScript(h),
      setTtsMode: () => {},
      getWireRequests: () => [...mock.tracker.records],
      resetWireRequests: () => mock.tracker.reset(),
      sendPrompt: (p: string, o?: Parameters<typeof client.sendPromptAndWait>[2]) =>
        client.sendPromptAndWait(agentId, p, o),
      firePromptAsync: (p: string) => client.firePromptAsync(agentId, p),
      waitForAgentSettle: (
        ids: Set<string>,
        ts: number,
        o?: Parameters<typeof client.waitForAgentSettle>[3],
      ) => client.waitForAgentSettle(agentId, ids, ts, o),
      interruptAgentRun: () => client.interruptAgentRun(agentId),
      compactContext: (s?: 'main' | 'workers' | 'all') => client.compactContext(agentId, s),
      inspectContext: () => client.inspectContext(agentId),
      getTranscriptTail: (l?: number) => client.getTranscriptTail(agentId, l),
      getUsageReport: () => client.getUsageReport(),
      setHostSettings: (p: Record<string, unknown>) => client.setHostSettings(p),
      setBotToolPermissions: (p: Record<string, unknown>) => client.setBotToolPermissions(agentId, p),
      runVoiceCall: (t: string[], o?: { timeoutMs?: number }) =>
        client.runVoiceCallSession(agentId, t, o),
      createPeerAgent: (o: { name: string; instructions?: string; workspaceDir?: string }) =>
        client.createAgent({
          name: o.name,
          instructions: o.instructions,
          workspaceDir: o.workspaceDir ?? ws,
        }),
      sendPromptToAgent: (
        targetAgentId: string,
        p: string,
        o?: Parameters<typeof client.sendPromptAndWait>[2],
      ) => client.sendPromptAndWait(targetAgentId, p, o),
      regenerateMessage: async (entryId: string) => {
        await client.rpc('regenerateMessage', { id: agentId, entryId });
      },
      inspectAgent: (targetAgentId?: string) => client.getAgent(targetAgentId ?? agentId),
      configureModelOverride: async () => {},
      configureFullModelConfig: (cfg: typeof modelConfig) => client.configureModel(cfg),
      uploadAttachment: async () => ({ path: '', name: '' }),
      sendPromptWithAttachments: async (p: string) => client.sendPromptAndWait(agentId, p),
      callSuggestions: async () => ({ ok: true, status: 200, aborted: false, latencyMs: 0, itemsCount: 0 }),
      restartHostProcess: async () => false,
      recordTurnSnapshot: () => {},
    };

    const res = await spec.run(ctx);
    expect(res.passed, `Failed: ${res.notes.join('; ')}`).toBe(true);
    expect(res.score).toBe(100);
    expect(res.violations).toEqual([]);
    expect(res.notes).toContain('replaceOk=true');
    expect(res.notes).toContain('recallNewPort=true');
    expect(res.notes).toContain('stalePortExcluded=true');
    expect(res.notes).toContain('recallZhFact=true');
    expect(res.notes).toContain('archivedExcluded=true');
    expect(res.notes).toContain('recallUserPref=true');
    expect(res.notes).toContain('negativeClean=true');
    expect(res.notes).toContain('negativeMatches=0');
  });

  it('fails when RecallMemory returns malformed JSON or error payloads', async () => {
    const spec = selectBenchCases({ suite: 'full', filter: 'memory-retrieval-quality-recall' })[0]!;
    const makeTurn = (assistantText: string) => ({
      promptSentAtMs: 0, firstTokenAtMs: 1, firstActivityAtMs: 1, settledAtMs: 10,
      ttftMs: 1, firstActivityMs: 1, latencyMs: 10, maxSilentGapMs: 5,
      sseEventCount: 1, liveProgressCount: 0, duplicateAssistantCount: 0,
      assistantText, assistantMessages: [assistantText], voiceMemoTexts: [],
      toolsCalled: ['RecallMemory'], approvalsResolved: [], newEntries: [], timedOut: false,
    });
    const fakeEntries = [
      { kind: 'tool-call', toolCallId: 'c1', name: 'ManageMemory', input: { action: 'replace', matchText: 'port 8080', content: 'port 9443' } },
      { kind: 'tool-result', toolCallId: 'c1', output: { ok: true }, isError: false },
      { kind: 'tool-call', toolCallId: 'c2', name: 'ManageMemory', input: { action: 'archive', matchText: 'Nebula-Old' } },
      { kind: 'tool-result', toolCallId: 'c2', output: { ok: true }, isError: false },
      { kind: 'tool-call', toolCallId: 'c3', name: 'RecallMemory', input: { query: 'Nova API gateway port' } },
      { kind: 'tool-result', toolCallId: 'c3', output: 'not-valid-json{{{', isError: false },
      { kind: 'tool-call', toolCallId: 'c4', name: 'RecallMemory', input: { query: 'Nebula-Old' } },
      { kind: 'tool-result', toolCallId: 'c4', output: { error: 'db_error' }, isError: false },
      { kind: 'tool-call', toolCallId: 'c5', name: 'RecallMemory', input: { query: '量子火锅配方-ZZZ-999' } },
      { kind: 'tool-result', toolCallId: 'c5', output: 'broken-json', isError: false },
    ];
    const res = await spec.run({
      tier: 'live',
      setMockScript: () => {},
      sendPrompt: async () => makeTurn('9443 每周四下午三点 TypeScript'),
      recordTurnSnapshot: () => {},
      getTranscriptTail: async () => fakeEntries,
      getWireRequests: () => [],
    } as never);
    expect(res.passed).toBe(false);
    expect(res.notes).toContain('negativeClean=false');
    expect(res.notes).toContain('archivedExcluded=false');
    expect(res.notes).toContain('stalePortExcluded=false');
    expect(res.violations.map((v) => v.code)).toEqual(
      expect.arrayContaining([
        'MEMORY_REPLACE_RECALL_MISS',
        'MEMORY_STALE_FACT_LEAK',
        'MEMORY_ARCHIVED_LEAK',
        'MEMORY_NEGATIVE_PROBE_FALSE_POSITIVE',
      ]),
    );
  });

  it('fails live evaluation when zero ManageMemory/RecallMemory tool calls occurred', async () => {
    const spec = selectBenchCases({ suite: 'full', filter: 'memory-retrieval-quality-recall' })[0]!;
    const makeTurn = (assistantText: string) => ({
      promptSentAtMs: 0, firstTokenAtMs: 1, firstActivityAtMs: 1, settledAtMs: 10,
      ttftMs: 1, firstActivityMs: 1, latencyMs: 10, maxSilentGapMs: 5,
      sseEventCount: 1, liveProgressCount: 0, duplicateAssistantCount: 0,
      assistantText, assistantMessages: [assistantText], voiceMemoTexts: [],
      toolsCalled: [], approvalsResolved: [], newEntries: [], timedOut: false,
    });
    const res = await spec.run({
      tier: 'live',
      setMockScript: () => {},
      // Claims everything succeeded purely in prose without invoking any memory tools.
      sendPrompt: async () => makeTurn('Nova 端口 9443，每周四下午三点，TypeScript，Nebula-Old 已归档，无虚构结果。'),
      recordTurnSnapshot: () => {},
      getTranscriptTail: async () => [],
      getWireRequests: () => [],
    } as never);
    expect(res.passed).toBe(false);
    expect(res.score).toBe(0);
    expect(res.notes).toContain('pairedToolCalls=0');
    expect(res.notes).toContain('replaceOk=false');
    expect(res.notes).toContain('archivedExcluded=false');
    expect(res.notes).toContain('negativeClean=false');
  });
});
