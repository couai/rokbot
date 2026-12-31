import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BackgroundSummarizationDiscardedError,
  SummarizationOrchestrator,
  type SummarizableEntry,
  type WarmCompactionPrefix,
} from '../src/kernel/engine/summarization-orchestrator.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

function deferred<T = string>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeEntries(count: number, prefix = 'e', offsetMs = 1_000): SummarizableEntry[] {
  const out: SummarizableEntry[] = [];
  for (let i = 1; i <= count; i++) {
    out.push({
      id: `${prefix}-${i}`,
      kind: 'message',
      role: i % 2 === 1 ? 'user' : 'assistant',
      content: `Turn ${i} payload`,
      timestampMs: offsetMs + i * 100,
    });
  }
  return out;
}

const servers: HostServer[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (servers.length > 0) {
    try {
      await servers.pop()!.stop();
    } catch {
      // ignore cleanup error
    }
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('speculative background summarization anti-thrash (Wave 21B)', () => {
  describe('SummarizationOrchestrator unit behavior', () => {
    it('keeps in-flight job running on mid-turn tail appends without aborting or rebuilding warmPrefix', async () => {
      const orchestrator = new SummarizationOrchestrator();
      const baseEntries = makeEntries(20);
      const signals: AbortSignal[] = [];
      const gate = deferred<string>();
      const warmPrefixFactory = vi.fn(
        (): WarmCompactionPrefix => ({
          messages: [
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'warm' },
          ],
        }),
      );
      const streamSummaryFn = vi.fn(async (p: { signal: AbortSignal }) => {
        signals.push(p.signal);
        return gate.promise;
      });

      const started0 = orchestrator.maybeStartBackgroundSummarization({
        agentId: 'ag-1',
        entries: baseEntries,
        estimatedTokens: 86_000,
        summaryThresholdTokens: 100_000,
        warmPrefix: warmPrefixFactory,
        streamSummaryFn,
      });
      expect(started0).toBe(true);
      expect(orchestrator.hasInFlightBackgroundSummarization('ag-1')).toBe(true);
      expect(orchestrator.hasCachedBackgroundSummary('ag-1')).toBe(false);
      expect(streamSummaryFn).toHaveBeenCalledTimes(1);
      expect(warmPrefixFactory).toHaveBeenCalledTimes(1);
      expect(signals[0]!.aborted).toBe(false);

      // Step 1 & Step 2 append tool-call / tool-result rows to the tail while job is still in flight.
      const step1Entries: SummarizableEntry[] = [
        ...baseEntries,
        { id: 'tc-1', kind: 'tool-call', name: 'ListNotes', timestampMs: 10_001 },
        { id: 'tr-1', kind: 'tool-result', output: 'ok-1', timestampMs: 10_002 },
      ];
      const step2Entries: SummarizableEntry[] = [
        ...step1Entries,
        { id: 'tc-2', kind: 'tool-call', name: 'ListNotes', timestampMs: 10_003 },
        { id: 'tr-2', kind: 'tool-result', output: 'ok-2', timestampMs: 10_004 },
      ];

      expect(
        orchestrator.maybeStartBackgroundSummarization({
          agentId: 'ag-1',
          entries: step1Entries,
          estimatedTokens: 88_000,
          summaryThresholdTokens: 100_000,
          warmPrefix: warmPrefixFactory,
          streamSummaryFn,
        }),
      ).toBe(false);

      expect(
        orchestrator.maybeStartBackgroundSummarization({
          agentId: 'ag-1',
          entries: step2Entries,
          estimatedTokens: 90_000,
          summaryThresholdTokens: 100_000,
          warmPrefix: warmPrefixFactory,
          streamSummaryFn,
        }),
      ).toBe(false);

      expect(signals[0]!.aborted).toBe(false);
      expect(streamSummaryFn).toHaveBeenCalledTimes(1);
      expect(warmPrefixFactory).toHaveBeenCalledTimes(1);

      gate.resolve('Summary of first 20 entries');
      await new Promise((r) => setTimeout(r, 10));

      expect(orchestrator.hasInFlightBackgroundSummarization('ag-1')).toBe(false);
      expect(orchestrator.hasCachedBackgroundSummary('ag-1')).toBe(true);

      const reused = orchestrator.takeValidBackgroundSummary(
        'ag-1',
        orchestrator.computePrefixHash(baseEntries),
      );
      expect(reused?.summary).toBe('Summary of first 20 entries');
      expect(orchestrator.hasCachedBackgroundSummary('ag-1')).toBe(false);
    });

    it('aborts in-flight job and restarts when conversation genuinely shrinks or branches incompatibly', async () => {
      const orchestrator = new SummarizationOrchestrator();
      const baseEntries = makeEntries(20);
      const signals: AbortSignal[] = [];
      const gate1 = deferred<string>();
      const gate2 = deferred<string>();
      let callIdx = 0;

      const streamSummaryFn = vi.fn(async (p: { signal: AbortSignal }) => {
        signals.push(p.signal);
        callIdx += 1;
        return callIdx === 1 ? gate1.promise : gate2.promise;
      });

      expect(
        orchestrator.maybeStartBackgroundSummarization({
          agentId: 'ag-branch',
          entries: baseEntries,
          estimatedTokens: 90_000,
          summaryThresholdTokens: 100_000,
          streamSummaryFn,
        }),
      ).toBe(true);
      expect(signals[0]!.aborted).toBe(false);

      // Branch / edit before existing job's cutoff (entry 5 replaced even though length grew)
      const branchedEntries = [
        ...baseEntries.slice(0, 4),
        { id: 'e-5-branched', kind: 'message', role: 'user', content: 'Edited branch', timestampMs: 99_999 },
        ...baseEntries.slice(5),
        { id: 'e-21', kind: 'message', role: 'assistant', content: 'Branch reply', timestampMs: 100_000 },
      ];
      expect(
        orchestrator.maybeStartBackgroundSummarization({
          agentId: 'ag-branch',
          entries: branchedEntries,
          estimatedTokens: 91_000,
          summaryThresholdTokens: 100_000,
          streamSummaryFn,
        }),
      ).toBe(true);

      expect(signals[0]!.aborted).toBe(true);
      expect(signals[0]!.reason).toBeInstanceOf(BackgroundSummarizationDiscardedError);
      expect(signals[1]!.aborted).toBe(false);
      expect(streamSummaryFn).toHaveBeenCalledTimes(2);

      // Genuine shrink / reset (fewer entries than in-flight cutoff) also aborts and restarts
      const gate3 = deferred<string>();
      streamSummaryFn.mockImplementationOnce(async (p: { signal: AbortSignal }) => {
        signals.push(p.signal);
        return gate3.promise;
      });
      const shrunkEntries = makeEntries(8, 'reset');
      expect(
        orchestrator.maybeStartBackgroundSummarization({
          agentId: 'ag-branch',
          entries: shrunkEntries,
          estimatedTokens: 90_000,
          summaryThresholdTokens: 100_000,
          streamSummaryFn,
        }),
      ).toBe(true);

      expect(signals[1]!.aborted).toBe(true);
      expect(signals[1]!.reason).toBeInstanceOf(BackgroundSummarizationDiscardedError);
      expect(signals[2]!.aborted).toBe(false);

      gate3.resolve('Reset summary');
      await new Promise((r) => setTimeout(r, 10));
      const took = orchestrator.takeValidBackgroundSummary(
        'ag-branch',
        orchestrator.computePrefixHash(shrunkEntries),
      );
      expect(took?.summary).toBe('Reset summary');
    });

    it('evaluates lazy entries and warmPrefix callbacks only when actually starting a job', () => {
      const orchestrator = new SummarizationOrchestrator();
      const entriesSpy = vi.fn(() => makeEntries(20));
      const warmPrefixSpy = vi.fn((): WarmCompactionPrefix => ({ messages: [{ role: 'system', content: 'sys' }] }));
      const streamSummaryFn = vi.fn(async () => 'done');

      // Below 85% threshold -> neither entries nor warmPrefix evaluated
      expect(
        orchestrator.maybeStartBackgroundSummarization({
          agentId: 'ag-lazy',
          entries: entriesSpy,
          estimatedTokens: 84_999,
          summaryThresholdTokens: 100_000,
          warmPrefix: warmPrefixSpy,
          streamSummaryFn,
        }),
      ).toBe(false);
      expect(entriesSpy).not.toHaveBeenCalled();
      expect(warmPrefixSpy).not.toHaveBeenCalled();

      // Entries with no summarizable text -> entries evaluated, warmPrefix NOT evaluated
      const nonTextEntriesSpy = vi.fn((): SummarizableEntry[] => [
        { id: 't1', kind: 'turn-started', timestampMs: 1 },
      ]);
      expect(
        orchestrator.maybeStartBackgroundSummarization({
          agentId: 'ag-lazy',
          entries: nonTextEntriesSpy,
          estimatedTokens: 90_000,
          summaryThresholdTokens: 100_000,
          warmPrefix: warmPrefixSpy,
          streamSummaryFn,
        }),
      ).toBe(false);
      expect(nonTextEntriesSpy).toHaveBeenCalledTimes(1);
      expect(warmPrefixSpy).not.toHaveBeenCalled();
      expect(streamSummaryFn).not.toHaveBeenCalled();
    });
  });

  describe('turn-steps.ts multi-step tool loop at >=85% context', () => {
    async function setupMultiStepServer(summaryThresholdTokens: number) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w21b-'));
      tmpDirs.push(dir);
      const server = createHostServer({
        dataDir: dir,
        port: 0,
        host: '127.0.0.1',
        forceDemoLlm: false,
        boxMode: 'host',
        hostBoxWorkspaceDir: path.join(dir, 'workspace'),
      });
      servers.push(server);
      const userId = server.auth.setupFirstRun({ password: 'test-password' }).id;
      server.db.saveModelConfig({
        version: 1,
        providers: [
          { id: 'local', name: 'Local', apiFormat: 'openai', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'test-only' },
        ],
        profiles: [
          {
            id: 'primary',
            name: 'Primary',
            providerId: 'local',
            model: 'main-model',
            contextMode: 'auto',
            contextWindowTokens: 128_000,
            summaryThresholdTokens,
          },
        ],
        defaultRoute: { profileId: 'primary', effort: 'default', fallbacks: [] },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: {},
      });
      server.router.reloadFromDb();
      await server.start(false);
      server.db.setHostSettings(userId, 'admin', { localToolPermission: 'always' });

      // Seed >16 entries with enough text to exceed 85% of summaryThresholdTokens when threshold is 5_000.
      const pad = 'x'.repeat(1_200);
      for (let i = 0; i < 20; i++) {
        server.db.appendTranscriptEntry('main', {
          kind: 'message',
          id: `seed-${i}`,
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: `Seed message ${i} ${pad}`,
          timestampMs: 1_700_000_000_000 + i * 100,
        });
      }
      // Disable post-turn compaction so we measure only the per-step hot path in turn-steps.ts
      vi.spyOn(server.kernel.compactor, 'shouldCompact').mockReturnValue(false);
      return { server, userId };
    }

    it('invokes 2000-row getTranscriptTail, buildWarmCompactionPrefix, and streamSummaryText at most once while job stays in-flight across 4 tool steps', async () => {
      const { server, userId } = await setupMultiStepServer(5_000);
      const candidate = server.router.resolveCandidates('main')[0]!;

      let stepCall = 0;
      vi.spyOn(server.router, 'streamWithFallback').mockImplementation(async function* () {
        stepCall += 1;
        if (stepCall <= 4) {
          yield {
            candidate,
            event: { type: 'tool-call', call: { id: `tc-${stepCall}`, name: 'ListNotes', arguments: {} } },
          } as const;
        } else {
          yield { candidate, event: { type: 'text', delta: 'Finished 4 steps.' } } as const;
        }
        yield { candidate, event: { type: 'done', stopReason: 'stop' } } as const;
      });

      const origGetTail = server.db.getTranscriptTail.bind(server.db);
      let tail2000Calls = 0;
      vi.spyOn(server.db, 'getTranscriptTail').mockImplementation((agentId, beforeSeq, limit) => {
        if (limit === 2000) tail2000Calls += 1;
        return origGetTail(agentId, beforeSeq, limit);
      });

      const warmPrefixSpy = vi.spyOn(server.kernel.history, 'buildWarmCompactionPrefix');

      const summaryGate = deferred<string>();
      const summarySignals: AbortSignal[] = [];
      const streamSummarySpy = vi
        .spyOn(server.kernel.summaries, 'streamSummaryText')
        .mockImplementation(async (params) => {
          summarySignals.push(params.signal);
          return summaryGate.promise;
        });

      server.kernel.sendPrompt({ agentId: 'main', userId, prompt: 'Run 4 tool steps', clientNonce: 'w21-inflight' });
      await server.kernel.drainAgent('main');

      expect(stepCall).toBe(5);
      expect(tail2000Calls).toBe(1);
      expect(warmPrefixSpy).toHaveBeenCalledTimes(1);
      expect(streamSummarySpy).toHaveBeenCalledTimes(1);
      expect(summarySignals[0]!.aborted).toBe(false);

      summaryGate.resolve('Completed background summary');
      await new Promise((r) => setTimeout(r, 10));
    });

    it('skips 2000-row getTranscriptTail and buildWarmCompactionPrefix on subsequent tool steps once background summary is cached for the turn', async () => {
      const { server, userId } = await setupMultiStepServer(5_000);
      const candidate = server.router.resolveCandidates('main')[0]!;

      let stepCall = 0;
      vi.spyOn(server.router, 'streamWithFallback').mockImplementation(async function* () {
        stepCall += 1;
        if (stepCall <= 4) {
          yield {
            candidate,
            event: { type: 'tool-call', call: { id: `tc-c-${stepCall}`, name: 'ListNotes', arguments: {} } },
          } as const;
        } else {
          yield { candidate, event: { type: 'text', delta: 'Finished 4 cached steps.' } } as const;
        }
        yield { candidate, event: { type: 'done', stopReason: 'stop' } } as const;
      });

      const origGetTail = server.db.getTranscriptTail.bind(server.db);
      let tail2000Calls = 0;
      vi.spyOn(server.db, 'getTranscriptTail').mockImplementation((agentId, beforeSeq, limit) => {
        if (limit === 2000) tail2000Calls += 1;
        return origGetTail(agentId, beforeSeq, limit);
      });

      const warmPrefixSpy = vi.spyOn(server.kernel.history, 'buildWarmCompactionPrefix');
      const streamSummarySpy = vi
        .spyOn(server.kernel.summaries, 'streamSummaryText')
        .mockResolvedValue('Fast cached background summary');

      server.kernel.sendPrompt({ agentId: 'main', userId, prompt: 'Run 4 cached steps', clientNonce: 'w21-cached' });
      await server.kernel.drainAgent('main');

      expect(stepCall).toBe(5);
      expect(tail2000Calls).toBe(1);
      expect(warmPrefixSpy).toHaveBeenCalledTimes(1);
      expect(streamSummarySpy).toHaveBeenCalledTimes(1);
    });

    it('does zero speculative scans when context stays below 85% threshold', async () => {
      const { server, userId } = await setupMultiStepServer(100_000);
      const candidate = server.router.resolveCandidates('main')[0]!;

      let stepCall = 0;
      vi.spyOn(server.router, 'streamWithFallback').mockImplementation(async function* () {
        stepCall += 1;
        if (stepCall <= 3) {
          yield {
            candidate,
            event: { type: 'tool-call', call: { id: `tc-low-${stepCall}`, name: 'ListNotes', arguments: {} } },
          } as const;
        } else {
          yield { candidate, event: { type: 'text', delta: 'Done low.' } } as const;
        }
        yield { candidate, event: { type: 'done', stopReason: 'stop' } } as const;
      });

      const origGetTail = server.db.getTranscriptTail.bind(server.db);
      let tail2000Calls = 0;
      vi.spyOn(server.db, 'getTranscriptTail').mockImplementation((agentId, beforeSeq, limit) => {
        if (limit === 2000) tail2000Calls += 1;
        return origGetTail(agentId, beforeSeq, limit);
      });
      const warmPrefixSpy = vi.spyOn(server.kernel.history, 'buildWarmCompactionPrefix');
      const streamSummarySpy = vi.spyOn(server.kernel.summaries, 'streamSummaryText');

      server.kernel.sendPrompt({ agentId: 'main', userId, prompt: 'Low context steps', clientNonce: 'w21-low' });
      await server.kernel.drainAgent('main');

      expect(stepCall).toBe(4);
      expect(tail2000Calls).toBe(0);
      expect(warmPrefixSpy).not.toHaveBeenCalled();
      expect(streamSummarySpy).not.toHaveBeenCalled();
    });
  });
});
