import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { startMockLlmServer, type MockLlmServerHandle } from '../benchmarks/mock-llm-server.js';
import { EventBus } from '../src/events/bus.js';
import {
  AutoCompactionController,
  compactMessagesInPlaceForOverflow,
  overflowSummaryMessage,
  prepareAutoCompactionPlan,
} from '../src/kernel/compaction.js';
import {
  computeEntriesPrefixHash,
  STRUCTURED_SUMMARY_SYSTEM_PROMPT,
  SummarizationOrchestrator,
  type SummarizableEntry,
} from '../src/kernel/engine/summarization-orchestrator.js';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.ROKBOT_IDLE_COMPACTION_TTL_MS;
  delete process.env.ROKBOT_IDLE_COMPACTION_POLL_MS;
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function createTestServer(opts?: { forceDemoLlm?: boolean }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-issue-725-'));
  let mock: MockLlmServerHandle | null = null;
  if (!opts?.forceDemoLlm) {
    mock = await startMockLlmServer();
  }
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    host: '127.0.0.1',
    forceDemoLlm: opts?.forceDemoLlm ?? false,
    boxMode: 'host',
    hostBoxWorkspaceDir: path.join(dir, 'workspace'),
  });
  const admin = server.auth.setupFirstRun({ password: 'test-password' });
  await server.start(false);
  cleanups.push(async () => {
    await server.stop();
    if (mock) await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { server, userId: admin.id, mock };
}

function appendMessages(
  server: HostServer,
  agentId: string,
  from: number,
  to: number,
  prefix = 'msg',
): void {
  for (let i = from; i <= to; i++) {
    server.db.appendTranscriptEntry(agentId, {
      kind: 'message',
      id: `${prefix}-${i}`,
      role: i % 2 === 1 ? 'user' : 'assistant',
      content: `${prefix} content #${i}`,
      timestampMs: 1_700_000_000_000 + i * 1000,
    });
  }
}

describe('Issue #725 Phase 1 — cumulative priorSummary across all compaction paths', () => {
  it('instructs Sections 1-3 to accumulate and formats priorSummary independently of slice(-120) and 600-char truncation', async () => {
    expect(STRUCTURED_SUMMARY_SYSTEM_PROMPT).toContain('Sections 1–3');
    expect(STRUCTURED_SUMMARY_SYSTEM_PROMPT).toContain('cumulative');
    expect(STRUCTURED_SUMMARY_SYSTEM_PROMPT).toContain('superseded');

    const longPrior = [
      '## 1. Standing User Rules & Preferences',
      '- Always write data under /srv/data/, never /var/lib/.',
      `- ${'PADDING_RULE '.repeat(60)}`,
      '## 3. Exact Facts, Accounts, Paths & IDs',
      '- DB user: rokbot_app, vault key: db/rokbot_app, TAIL_FACT_SENTINEL.',
    ].join('\n');
    expect(longPrior.length).toBeGreaterThan(900);

    const manyEntries: SummarizableEntry[] = Array.from({ length: 135 }, (_, i) => ({
      id: `e-${i + 1}`,
      kind: 'message',
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Turn entry ${i + 1}`,
      timestampMs: 1_700_000_000_000 + i * 100,
    }));

    expect(computeEntriesPrefixHash(manyEntries, longPrior)).not.toBe(
      computeEntriesPrefixHash(manyEntries, 'different prior'),
    );
    expect(computeEntriesPrefixHash(manyEntries, longPrior)).not.toBe(
      computeEntriesPrefixHash(manyEntries),
    );

    const orchestrator = new SummarizationOrchestrator();
    let capturedPrompt = '';
    const llmRes = await orchestrator.summarizeNow({
      agentId: 'ag-1',
      entries: manyEntries,
      priorSummary: longPrior,
      useLlm: true,
      streamSummaryFn: async (p) => {
        capturedPrompt = p.transcriptText;
        return 'Merged 7-section summary';
      },
    });
    expect(llmRes.source).toBe('llm');
    expect(capturedPrompt).toContain('[Previous handoff note]');
    expect(capturedPrompt).toContain('[New conversation since then]');
    expect(capturedPrompt).toContain('TAIL_FACT_SENTINEL');
    expect(capturedPrompt).toContain('/srv/data/');
    expect(capturedPrompt).not.toContain('Turn entry 1\n');
    expect(capturedPrompt).toContain('Turn entry 135');

    // Extractive fallback also preserves priorSummary when offline / LLM unavailable.
    const fallbackRes = await orchestrator.summarizeNow({
      agentId: 'ag-1',
      entries: manyEntries.slice(-5),
      priorSummary: longPrior,
      tokensBefore: 12_345,
      useLlm: false,
    });
    expect(fallbackRes.source).toBe('fallback');
    expect(fallbackRes.summary).toContain('TAIL_FACT_SENTINEL');
    expect(fallbackRes.summary).toContain('Compacted 5 entries');
  });

  it('aligns 85% background pre-compaction prefixHash with compactIfNeededAsync and reuses cache with priorSummary', async () => {
    const { server, userId, mock } = await createTestServer();
    const local = { id: 'local', name: 'Local', apiFormat: 'openai' as const, baseUrl: mock!.url, apiKey: 'test-only' };
    server.db.saveModelConfig({
      version: 1,
      providers: [local],
      profiles: [
        {
          id: 'chat',
          name: 'Chat',
          providerId: 'local',
          model: 'main-model',
          contextWindowTokens: 128_000,
          summaryThresholdTokens: 50,
          contextMode: 'auto',
        },
        {
          id: 'cmp',
          name: 'Compaction',
          providerId: 'local',
          model: 'cmp-model',
          contextWindowTokens: 128_000,
        },
      ],
      defaultRoute: { profileId: 'chat', effort: 'default', fallbacks: [] },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: { compaction: { profileId: 'cmp', effort: 'default' } },
    });
    server.router.reloadFromDb();

    const priorRule = '## Standing User Rules & Preferences\n- Use /srv/data/, DB user rokbot_app.';
    const seedOld = server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'old-1',
      role: 'user',
      content: 'Old turn before checkpoint 1',
      timestampMs: 1_700_000_000_000,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'context-compaction',
      id: 'cmp-1',
      isSummary: true,
      summary: priorRule,
      compactedThroughSeq: seedOld.seq,
      timestampMs: 1_700_000_001_000,
    });

    // Interleave turn markers, kickoff-*, and contextExcluded turns around real entries and a tool pair
    // near the keepRecent=16 split boundary to exercise alignArchiveSplit + model-visible filtering.
    appendMessages(server, 'main', 1, 14, 'batch1');
    server.db.appendTranscriptEntry('main', {
      kind: 'kickoff-dummy' as never,
      id: 'kickoff-1',
      requestId: 'req-k1',
      message: { type: 'text', content: 'Working on it...' },
      timestampMs: 1_700_000_020_000,
    } as TolerantTranscriptEntry);
    server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'kickoff-2',
      requestId: 'req-k2',
      message: { type: 'text', content: 'Kickoff bubble' },
      timestampMs: 1_700_000_021_000,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'silent-auto-msg',
      role: 'assistant',
      requestId: 'req-silent',
      content: 'SILENT_AUTOMATION_INTERNAL',
      timestampMs: 1_700_000_022_000,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'turn-ended',
      id: 'te-silent',
      requestId: 'req-silent',
      status: 'completed',
      contextExcluded: true,
      timestampMs: 1_700_000_023_000,
    } as TolerantTranscriptEntry);
    server.db.appendTranscriptEntry('main', {
      kind: 'tool-call',
      id: 'tc-split',
      toolCallId: 'call-split',
      name: 'box_list_files',
      input: { path: '.' },
      status: 'completed',
      timestampMs: 1_700_000_024_000,
    } as unknown as TolerantTranscriptEntry);
    server.db.appendTranscriptEntry('main', {
      kind: 'tool-result',
      id: 'tr-split',
      toolCallId: 'call-split',
      output: 'ok',
      isError: false,
      timestampMs: 1_700_000_025_000,
    } as unknown as TolerantTranscriptEntry);
    appendMessages(server, 'main', 15, 28, 'batch2');

    server.db.setHostSettings(userId, 'admin', { localToolPermission: 'always' });
    server.connectors.setBotToolPermissions('main', {
      connectors: { box: 'allow' },
      tools: { box_list_files: 'allow' },
    });

    const bgSpy = vi.spyOn(server.kernel.summarizer, 'maybeStartBackgroundSummarization');
    const sumSpy = vi.spyOn(server.kernel.summarizer, 'summarizeNow');

    const summaryInputs: string[] = [];
    let chatTurnStep = 0;
    mock!.setScript((body) => {
      const lastContent = String(body.messages.at(-1)?.content ?? '');
      if (body.model === 'cmp-model') {
        summaryInputs.push(lastContent);
        return { text: '## Standing User Rules & Preferences\n- Use /srv/data/, DB user rokbot_app.\n## Current Work\n- Checked.' };
      }
      if (chatTurnStep === 0) {
        chatTurnStep++;
        return { toolCalls: [{ id: 'tc-bg-1', name: 'box_list_files', arguments: { path: '.' } }] };
      }
      // Silent sentinel on final step so no extra send-message shifts tail.length after step 0.
      return { text: 'NO_REPLY' };
    });

    server.kernel.sendPrompt({ agentId: 'main', userId, prompt: 'Continue working', clientNonce: 'n-bg' });
    await server.kernel.drainAgent('main');

    expect(bgSpy).toHaveBeenCalled();
    expect(bgSpy.mock.calls[0]![0].priorSummary).toBe(priorRule);
    const bgEntries = bgSpy.mock.calls[0]![0].entries;
    expect(bgEntries.some((e) => e.id === 'old-1' || e.id === 'cmp-1' || e.id === 'kickoff-2')).toBe(false);
    expect(bgEntries.some((e) => e.id === 'silent-auto-msg')).toBe(false);

    // Wait briefly if background summarization promise is settling, then verify compactIfNeededAsync
    // matches the exact prefixHash (even after turn-ended was appended) and reuses background_cache.
    expect(sumSpy).toHaveBeenCalled();
    const sumResult = await sumSpy.mock.results[0]!.value as { source: string };
    expect(sumResult.source).toBe('background_cache');
    expect(summaryInputs).toHaveLength(1);
    expect(summaryInputs[0]).toContain('[Previous handoff note]');
    expect(summaryInputs[0]).toContain(priorRule);

    const latest = server.db.getLatestActiveCompaction('main');
    expect(latest?.summary).toContain('rokbot_app');
  });

  it('prepareAutoCompactionPlan excludes turn markers so mid-turn and post-turn plans stay identical', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-plan-725-'));
    const db = new HostDatabase(dir);
    cleanups.push(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const now = Date.now();
    db.db
      .prepare("INSERT INTO users (id, username, display_name, password_hash, role, created_at_ms, updated_at_ms) VALUES ('u1', 'u1', 'U1', 'h', 'admin', ?, ?)")
      .run(now, now);
    db.db
      .prepare("INSERT INTO agents (id, name, owner_user_id, is_group, created_at_ms, updated_at_ms) VALUES ('a1', 'A1', 'u1', 0, ?, ?)")
      .run(now, now);

    db.appendTranscriptEntry('a1', { kind: 'turn-started', id: 'ts-0', turnId: 't0', requestId: 'r0', steeredEntryIds: [], timestampMs: 1 });
    for (let i = 1; i <= 20; i++) {
      db.appendTranscriptEntry('a1', { kind: 'message', id: `m-${i}`, role: i % 2 ? 'user' : 'assistant', content: `m-${i}`, timestampMs: 10 + i });
    }
    const midTurnPlan = prepareAutoCompactionPlan(db, 'a1');
    db.appendTranscriptEntry('a1', { kind: 'turn-ended', id: 'te-0', turnId: 't0', requestId: 'r0', status: 'completed', steeredEntryIds: [], durationMs: 5, usage: { input: 1, output: 1, total: 2 }, timestampMs: 100 } as TolerantTranscriptEntry);
    const postTurnPlan = prepareAutoCompactionPlan(db, 'a1');

    expect(midTurnPlan.toArchive.map((e) => e.id)).toEqual(postTurnPlan.toArchive.map((e) => e.id));
    expect(computeEntriesPrefixHash(midTurnPlan.toArchive as SummarizableEntry[], midTurnPlan.priorSummary)).toBe(
      computeEntriesPrefixHash(postTurnPlan.toArchive as SummarizableEntry[], postTurnPlan.priorSummary),
    );
  });

  it('idle compaction uses LLM + priorSummary instead of overwriting 7-section summary with extractive fragments', async () => {
    process.env.ROKBOT_IDLE_COMPACTION_TTL_MS = '1000';
    process.env.ROKBOT_IDLE_COMPACTION_POLL_MS = '500';
    const { server, mock } = await createTestServer();
    const local = { id: 'local', name: 'Local', apiFormat: 'openai' as const, baseUrl: mock!.url, apiKey: 'test-only' };
    server.db.saveModelConfig({
      version: 1,
      providers: [local],
      profiles: [
        {
          id: 'chat',
          name: 'Chat',
          providerId: 'local',
          model: 'main-model',
          contextWindowTokens: 128_000,
          summaryThresholdTokens: 5_000,
          contextMode: 'auto',
        },
        {
          id: 'cmp',
          name: 'Compaction',
          providerId: 'local',
          model: 'cmp-model',
          contextWindowTokens: 128_000,
        },
      ],
      defaultRoute: { profileId: 'chat', effort: 'default', fallbacks: [] },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: { compaction: { profileId: 'cmp', effort: 'default' } },
    });
    server.router.reloadFromDb();

    const priorLlmSummary = [
      '## 1. Standing User Rules & Preferences',
      '- Use /srv/data/ instead of /var/lib/.',
      '## 3. Exact Facts, Accounts, Paths & IDs',
      '- Account: rokbot_app, vault: db/rokbot_app.',
    ].join('\n');

    const oldEntry = server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'idle-old-1',
      role: 'user',
      content: 'Initial rule setup',
      timestampMs: 1_700_000_000_000,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'context-compaction',
      id: 'cmp-idle-prior',
      isSummary: true,
      summary: priorLlmSummary,
      compactedThroughSeq: oldEntry.seq,
      timestampMs: 1_700_000_001_000,
    });
    appendMessages(server, 'main', 1, 24, 'idle');

    let sawPriorInIdleLlm = false;
    mock!.setScript((body) => {
      const userPrompt = String(body.messages.at(-1)?.content ?? '');
      if (userPrompt.includes('db/rokbot_app') && userPrompt.includes('[Previous handoff note]')) {
        sawPriorInIdleLlm = true;
      }
      return {
        text: `${priorLlmSummary}\n## 6. Work Done & Deliverables\n- Processed idle batch.`,
      };
    });

    const now = Date.now();
    server.kernel.idleCompaction.markActivity('main', 20_000, now - 10 * 60_000);
    const triggered = await server.kernel.idleCompaction.tick(now);
    expect(triggered).toContain('main');
    expect(sawPriorInIdleLlm).toBe(true);

    const latest = server.db.getLatestActiveCompaction('main');
    expect(latest?.summary).toContain('db/rokbot_app');
    expect(latest?.summary).toContain('/srv/data/');
    expect(latest?.summary).not.toMatch(/^\[Auto-compacted/);

    // Direct synchronous compactIfNeeded() on cache miss must also retain priorSummary.
    appendMessages(server, 'main', 25, 45, 'sync-after');
    const bus = new EventBus();
    const syncController = new AutoCompactionController(server.db, bus, server.kernel.summarizer);
    const syncRes = syncController.compactIfNeeded({
      agentId: 'main',
      ownerUserId: server.db.getAgentRecord('main')!.ownerUserId,
      estimatedTokens: 50_000,
      summaryThresholdTokens: 5_000,
    });
    expect(syncRes.compacted).toBe(true);
    const afterSync = server.db.getLatestActiveCompaction('main');
    expect(afterSync?.summary).toContain('db/rokbot_app');
    expect(afterSync?.summary).toContain('[Auto-compacted');
  });

  it('passes priorSummary as first-class arg in slimLegacyContext and manual compactContext (>120 entries, >600 chars)', async () => {
    const { server, mock } = await createTestServer();
    const local = { id: 'local', name: 'Local', apiFormat: 'openai' as const, baseUrl: mock!.url, apiKey: 'test-only' };
    server.db.saveModelConfig({
      version: 1,
      providers: [local],
      profiles: [
        { id: 'chat', name: 'Chat', providerId: 'local', model: 'main-model', contextWindowTokens: 128_000 },
        { id: 'cmp', name: 'Compaction', providerId: 'local', model: 'cmp-model', contextWindowTokens: 128_000 },
      ],
      defaultRoute: { profileId: 'chat', effort: 'default', fallbacks: [] },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: { compaction: { profileId: 'cmp', effort: 'default' } },
    });
    server.router.reloadFromDb();

    const longPrior = [
      '## 1. Standing User Rules & Preferences',
      `- ${'KEEP_RULE '.repeat(80)}`,
      '- CRITICAL_RULE_END: always write to /srv/data/.',
    ].join('\n');
    expect(longPrior.length).toBeGreaterThan(750);

    const seed = server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 's0',
      role: 'user',
      content: 'seed',
      timestampMs: 1_700_000_000_000,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'context-compaction',
      id: 'cmp-prior',
      isSummary: true,
      summary: longPrior,
      compactedThroughSeq: seed.seq,
      timestampMs: 1_700_000_001_000,
    });

    // Seed tool bursts for slimLegacyContext
    for (let i = 1; i <= 12; i++) {
      server.db.appendTranscriptEntry('main', {
        kind: 'message',
        id: `slim-u-${i}`,
        role: 'user',
        content: `Slim task ${i}`,
        timestampMs: 1_700_000_010_000 + i * 100,
      });
      if (i <= 4) {
        server.db.appendTranscriptEntry('main', {
          kind: 'tool-call',
          id: `slim-tc-${i}`,
          toolCallId: `sc-${i}`,
          name: 'box_exec',
          input: { command: 'ls' },
          status: 'completed',
          timestampMs: 1_700_000_010_020 + i * 100,
        } as unknown as TolerantTranscriptEntry);
        server.db.appendTranscriptEntry('main', {
          kind: 'tool-result',
          id: `slim-tr-${i}`,
          toolCallId: `sc-${i}`,
          output: 'Z'.repeat(800),
          isError: false,
          timestampMs: 1_700_000_010_040 + i * 100,
        } as unknown as TolerantTranscriptEntry);
      }
      server.db.appendTranscriptEntry('main', {
        kind: 'send-message',
        id: `slim-a-${i}`,
        message: { type: 'text', content: `Done ${i}` },
        timestampMs: 1_700_000_010_060 + i * 100,
      });
    }

    const promptsSeen: string[] = [];
    mock!.setScript((body) => {
      promptsSeen.push(String(body.messages.at(-1)?.content ?? ''));
      return { text: `${longPrior}\n## 6. Work Done & Deliverables\n- Merged.` };
    });

    const slimRes = await server.kernel.slimLegacyContext('main', { keepRecentMessages: 6 });
    expect(slimRes.slimmed).toBe(true);
    expect(promptsSeen.at(-1)).toContain('[Previous handoff note]');
    expect(promptsSeen.at(-1)).toContain('CRITICAL_RULE_END');

    // Now append 130 entries (> slice(-120)) and call manual compactContext.
    appendMessages(server, 'main', 1, 130, 'manual');
    const sumSpy = vi.spyOn(server.kernel.summarizer, 'summarizeNow');
    const manualRes = await server.kernel.compactContext('main');
    expect(manualRes.compacted).toBe(true);

    const lastCall = sumSpy.mock.calls.at(-1)![0];
    expect(lastCall.priorSummary).toContain('CRITICAL_RULE_END');
    expect(lastCall.entries.length).toBeGreaterThan(120);
    expect(lastCall.entries.every((e) => !String(e.content ?? '').includes('[Previous compacted context summary]'))).toBe(true);
    expect(promptsSeen.at(-1)).toContain('[Previous handoff note]');
    expect(promptsSeen.at(-1)).toContain('CRITICAL_RULE_END');
  });

  it('preserves prior summary across overflow compaction (both inlineSummary and system summary)', async () => {
    const longOverflowPrior = [
      '## 1. Standing User Rules & Preferences',
      `- ${'OVF_PAD '.repeat(85)}`,
      '- OVERFLOW_RULE_SENTINEL: never touch /var/lib/.',
    ].join('\n');
    expect(longOverflowPrior.length).toBeGreaterThan(750);

    const orchestrator = new SummarizationOrchestrator();
    const tailMsgs: ChatMessage[] = Array.from({ length: 125 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `Overflow turn message ${i + 1}`,
    }));

    // Case 1: inlineSummary injected as role:'user' via overflowSummaryMessage -> next overflow preserves full priorSummary.
    let capturedLlmInput = '';
    const res1 = await compactMessagesInPlaceForOverflow({
      agentId: 'ag-ovf',
      messages: [
        { role: 'system', content: 'Base system prompt' },
        overflowSummaryMessage(longOverflowPrior),
        ...tailMsgs,
      ],
      attempt: 1,
      summarizer: orchestrator,
      useLlm: true,
      streamSummaryFn: async (p) => {
        capturedLlmInput = p.transcriptText;
        return `${longOverflowPrior}\n## 7. Current Work\n- Recovered.`;
      },
    });
    expect(res1).not.toBeNull();
    expect(capturedLlmInput).toContain('[Previous handoff note]');
    expect(capturedLlmInput).toContain('OVERFLOW_RULE_SENTINEL');
    expect(res1!.summary).toContain('OVERFLOW_RULE_SENTINEL');

    // Case 2: offline/demo fallback on inlineSummary also preserves full priorSummary.
    const res2 = await compactMessagesInPlaceForOverflow({
      agentId: 'ag-ovf',
      messages: [
        { role: 'system', content: 'Base system prompt' },
        overflowSummaryMessage(longOverflowPrior),
        ...tailMsgs,
      ],
      attempt: 1,
      summarizer: orchestrator,
      useLlm: false,
    });
    expect(res2).not.toBeNull();
    expect(res2!.summary).toContain('OVERFLOW_RULE_SENTINEL');
    expect(res2!.summary).toContain('[Auto-compacted');

    // Case 3: prior normal compaction injected as role:'system' ("Prior conversation summary:\n...")
    // is extracted into priorSummary and merged (not left behind and dropped on next turn).
    let capturedSystemPriorInput = '';
    const res3 = await compactMessagesInPlaceForOverflow({
      agentId: 'ag-ovf',
      messages: [
        { role: 'system', content: 'Base system prompt' },
        {
          role: 'system',
          content: `Prior conversation summary (as of 2026-12-31 15:00 (Asia/Shanghai)):\nEarlier turns before this summary are searchable via \`search_transcripts\`.\n${longOverflowPrior}`,
        },
        ...tailMsgs.slice(0, 8),
      ],
      attempt: 1,
      summarizer: orchestrator,
      useLlm: true,
      streamSummaryFn: async (p) => {
        capturedSystemPriorInput = p.transcriptText;
        return `${longOverflowPrior}\n## 7. Current Work\n- Merged from system prior.`;
      },
    });
    expect(res3).not.toBeNull();
    expect(capturedSystemPriorInput).toContain('[Previous handoff note]');
    expect(capturedSystemPriorInput).toContain('OVERFLOW_RULE_SENTINEL');
    // Synthetic prior system message should not be duplicated alongside overflowSummaryMessage.
    expect(res3!.messages.filter((m) => m.role === 'system')).toHaveLength(1);
    expect(res3!.messages[1]!.role).toBe('user');
    expect(res3!.messages[1]!.content).toContain('OVERFLOW_RULE_SENTINEL');

    // Case 4: end-to-end DB + chat-history: after an inlineSummary checkpoint, a subsequent auto-compaction receives it as priorSummary.
    const { server, userId } = await createTestServer({ forceDemoLlm: true });
    const oldEntry = server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'ovf-db-1',
      role: 'user',
      content: 'Old msg',
      timestampMs: 1_700_000_000_000,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'context-compaction',
      id: 'cmp-inline-prev',
      isSummary: true,
      inlineSummary: true,
      summary: longOverflowPrior,
      compactedThroughSeq: oldEntry.seq,
      timestampMs: 1_700_000_001_000,
    });
    appendMessages(server, 'main', 1, 24, 'after-inline');

    let nextCompactionSawInlinePrior = false;
    const cmpAfterInline = await server.kernel.compactor.compactIfNeededAsync({
      agentId: 'main',
      ownerUserId: userId,
      estimatedTokens: 150_000,
      summaryThresholdTokens: 50_000,
      useLlm: true,
      streamSummaryFn: async (p) => {
        if (p.transcriptText.includes('OVERFLOW_RULE_SENTINEL')) {
          nextCompactionSawInlinePrior = true;
        }
        return `${longOverflowPrior}\n## 7. Current Work\n- Survived inlineSummary.`;
      },
    });
    expect(cmpAfterInline.compacted).toBe(true);
    expect(nextCompactionSawInlinePrior).toBe(true);
  });
});
