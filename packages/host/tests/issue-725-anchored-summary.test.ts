import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AnchoredCompactionSummarySchema,
  ContextCompactionTranscriptEntrySchema,
  type AnchoredCompactionSummary,
  type TolerantTranscriptEntry,
} from '@rokbot/protocol';
import { startMockLlmServer, type MockLlmServerHandle } from '../benchmarks/mock-llm-server.js';
import {
  ANCHORED_SUMMARY_LIMITS,
  applyAnchoredDelta,
  buildAnchoredFallbackResult,
  dedupeAnchoredItems,
  enforceAnchoredBudget,
  formatAnchoredPriorForPrompt,
  formatCompactionSummaryForInjection,
  mergeCompactionOutput,
  parseAnchoredDeltaJson,
  parseAnchoredSummaryFromMarkdown,
  renderAnchoredSummary,
} from '../src/kernel/engine/anchored-summary.js';
import {
  compactMessagesInPlaceForOverflow,
  prepareAutoCompactionPlan,
} from '../src/kernel/compaction.js';
import { SummarizationOrchestrator, type SummarizableEntry } from '../src/kernel/engine/summarization-orchestrator.js';
import { computeCohortPromptCacheKey, extractStaticSystemPrompt } from '../src/kernel/providers/canonical-json.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function makeTempDb(): { db: HostDatabase; agentId: string; userId: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-anchored-725-'));
  const db = new HostDatabase(dir);
  const now = Date.now();
  db.db
    .prepare(
      "INSERT INTO users (id, username, display_name, password_hash, role, created_at_ms, updated_at_ms) VALUES ('u1', 'u1', 'U1', 'h', 'admin', ?, ?)",
    )
    .run(now, now);
  db.db
    .prepare(
      "INSERT INTO agents (id, name, owner_user_id, is_group, created_at_ms, updated_at_ms) VALUES ('a1', 'A1', 'u1', 0, ?, ?)",
    )
    .run(now, now);
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { db, agentId: 'a1', userId: 'u1' };
}

async function createTestServer(opts?: { forceDemoLlm?: boolean }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-anchored-srv-'));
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

function appendTurns(server: HostServer, agentId: string, from: number, to: number, prefix = 'turn'): void {
  for (let i = from; i <= to; i++) {
    server.db.appendTranscriptEntry(agentId, {
      kind: 'message',
      id: `${prefix}-${i}`,
      role: i % 2 === 1 ? 'user' : 'assistant',
      content: `${prefix} #${i}`,
      timestampMs: 1_700_000_000_000 + i * 1000,
    });
  }
}

describe('Issue #725 Phase 2 — Anchored Iterative Summarization', () => {
  it('round-trips anchoredSummary through protocol schema, SQLite storage, and getLatestActiveCompaction', () => {
    const sample: AnchoredCompactionSummary = {
      standing: ['Always write data under /srv/data/, never /var/lib/.'],
      decisions: ['Use PostgreSQL 16 (rejected SQLite for prod).'],
      facts: ['DB user: rokbot_app, vault key: db/rokbot_app.'],
      recent: '## 4. Recent Dated State & Open Tasks\n- Verified DB migration.',
    };

    const parsedSchema = AnchoredCompactionSummarySchema.parse(sample);
    expect(parsedSchema).toEqual(sample);

    const wireEntry = ContextCompactionTranscriptEntrySchema.parse({
      kind: 'context-compaction',
      id: 'cmp-rt-1',
      summary: renderAnchoredSummary(sample),
      anchoredSummary: sample,
      compactedEntriesCount: 12,
      timestampMs: 1_700_000_000_000,
    });
    expect(wireEntry.anchoredSummary).toEqual(sample);

    const { db, agentId } = makeTempDb();
    db.appendTranscriptEntry(agentId, wireEntry as unknown as TolerantTranscriptEntry);
    const loaded = db.getLatestActiveCompaction(agentId);
    expect(loaded).not.toBeNull();
    expect(loaded!.anchoredSummary).toEqual(sample);
    expect(loaded!.summary).toBe(renderAnchoredSummary(sample));

    // Even if summary is omitted on a stored anchored entry, getLatestActiveCompaction renders it.
    db.appendTranscriptEntry(agentId, {
      kind: 'context-compaction',
      id: 'cmp-rt-2',
      anchoredSummary: sample,
      timestampMs: 1_700_000_005_000,
    } as unknown as TolerantTranscriptEntry);
    const loadedRendered = db.getLatestActiveCompaction(agentId);
    expect(loadedRendered!.id).toBe('cmp-rt-2');
    expect(loadedRendered!.anchoredSummary).toEqual(sample);
    expect(loadedRendered!.summary).toContain('/srv/data/');
    expect(loadedRendered!.summary).toContain('rokbot_app');
  });

  it('applies incremental ADD / SUPERSEDE / DROP ops without tag-index shift or summary-of-summary drift', () => {
    // 1. Initial compaction via JSON ops
    const step1 = mergeCompactionOutput({
      rawOutput: JSON.stringify({
        ops: [
          { op: 'add', section: 'standing', text: 'Always write data under /srv/data/, never /var/lib/.' },
          { op: 'add', section: 'standing', text: 'Reply in concise Chinese.' },
          { op: 'add', section: 'standing', text: 'Never use Markdown tables.' },
          { op: 'add', section: 'decisions', text: 'Use PostgreSQL 16 (rejected SQLite).' },
          { op: 'add', section: 'facts', text: 'DB user: rokbot_app, vault key: db/rokbot_app.' },
        ],
        recent: '## 4. Recent Dated State & Open Tasks\n- Bootstrapped schema.\n## 7. Current Work & Next Step\n- Run smoke tests.',
      }),
    });
    expect(step1.anchoredSummary).toBeDefined();
    expect(step1.anchoredSummary!.standing).toHaveLength(3);
    expect(step1.anchoredSummary!.decisions).toHaveLength(1);
    expect(step1.anchoredSummary!.facts).toHaveLength(1);

    // 2. Second compaction: LLM sees [S1], [S2], [S3], [D1], [F1] and emits ops: []
    const promptForStep2 = formatAnchoredPriorForPrompt(step1.summary, step1.anchoredSummary);
    expect(promptForStep2).toContain('[S1] Always write data under /srv/data/, never /var/lib/.');
    expect(promptForStep2).toContain('[S2] Reply in concise Chinese.');
    expect(promptForStep2).toContain('[S3] Never use Markdown tables.');
    expect(promptForStep2).toContain('[F1] DB user: rokbot_app, vault key: db/rokbot_app.');

    const step2 = mergeCompactionOutput({
      rawOutput: '```json\n{"ops":[],"recent":"## 7. Current Work & Next Step\\n- Smoke tests passed."}\n```',
      priorSummary: step1.summary,
      priorAnchored: step1.anchoredSummary,
    });
    // Sections 1-3 remain byte-for-byte identical across compaction #2!
    expect(step2.anchoredSummary!.standing).toEqual(step1.anchoredSummary!.standing);
    expect(step2.anchoredSummary!.decisions).toEqual(step1.anchoredSummary!.decisions);
    expect(step2.anchoredSummary!.facts).toEqual(step1.anchoredSummary!.facts);
    expect(step2.anchoredSummary!.recent).toContain('Smoke tests passed.');

    // 3. Third compaction: simultaneous drop S1 + supersede S3 by tag, supersede F1 by substring, add D2.
    const step3 = mergeCompactionOutput({
      rawOutput: JSON.stringify({
        ops: [
          { op: 'drop', section: 'standing', target: 'S1' },
          { op: 'supersede', section: 'standing', target: 'S3', text: 'Markdown tables allowed only for release notes.' },
          { op: 'supersede', section: 'facts', target: 'rokbot_app', text: 'DB user: rokbot_prod, vault key: db/rokbot_prod.' },
          { op: 'add', section: 'decisions', text: 'Deploy on port 18990.' },
          // Unmatched supersede falls back to add rather than dropping new fact.
          { op: 'supersede', section: 'facts', target: 'NONEXISTENT_F99', text: 'Cluster ID: cl-9876.' },
        ],
        recent: '## 7. Current Work & Next Step\n- Ready for rollout.',
      }),
      priorSummary: step2.summary,
      priorAnchored: step2.anchoredSummary,
    });

    expect(step3.anchoredSummary!.standing).toEqual([
      'Reply in concise Chinese.',
      'Markdown tables allowed only for release notes.',
    ]);
    expect(step3.anchoredSummary!.decisions).toEqual([
      'Use PostgreSQL 16 (rejected SQLite).',
      'Deploy on port 18990.',
    ]);
    expect(step3.anchoredSummary!.facts).toEqual([
      'DB user: rokbot_prod, vault key: db/rokbot_prod.',
      'Cluster ID: cl-9876.',
    ]);

    // 4. Supersede with empty/None text acts as drop
    const step4 = applyAnchoredDelta(step3.anchoredSummary, {
      ops: [{ op: 'supersede', section: 'decisions', target: 'D2', text: 'None' }],
      recent: '## 7. Current Work & Next Step\n- Done.',
    });
    expect(step4.decisions).toEqual(['Use PostgreSQL 16 (rejected SQLite).']);
  });

  it('parses anchored delta JSON when "recent" contains fenced code blocks (bare or outer-fenced)', () => {
    const recentWithFences = [
      '## 4. Recent Dated State & Open Tasks',
      '- Ran migration check:',
      '```bash',
      'psql -c "SELECT {count}"',
      '```',
      '## 7. Current Work & Next Step',
      '- Verify config:',
      '```json',
      '{"port": 18990}',
      '```',
    ].join('\n');

    // Bare JSON with inner code blocks
    const bareRaw = JSON.stringify({
      ops: [{ op: 'add', section: 'facts', text: 'Port: 18990' }],
      recent: recentWithFences,
    });
    const parsedBare = parseAnchoredDeltaJson(bareRaw);
    expect(parsedBare).not.toBeNull();
    expect(parsedBare!.ops).toEqual([{ op: 'add', section: 'facts', text: 'Port: 18990' }]);
    expect(parsedBare!.recent).toBe(recentWithFences);

    // Outer ```json ... ``` fence wrapping JSON that contains inner fenced code blocks + trailing braced text
    const outerFencedRaw = `\`\`\`json\n${bareRaw}\n\`\`\`\nNote: {ok}`;
    const parsedOuter = parseAnchoredDeltaJson(outerFencedRaw);
    expect(parsedOuter).not.toBeNull();
    expect(parsedOuter!.ops).toEqual([{ op: 'add', section: 'facts', text: 'Port: 18990' }]);
    expect(parsedOuter!.recent).toBe(recentWithFences);
  });

  it('deduplicates repeated/placeholder items and enforces item, section, and total budget caps', () => {
    const deduped = dedupeAnchoredItems([
      '- Always use /srv/data/',
      '  always   use /srv/data/  ',
      '[S1] Always use /srv/data/',
      'None',
      '(none)',
      'N/A',
      '无',
      'Keep logs concise',
    ]);
    expect(deduped).toEqual(['Always use /srv/data/', 'Keep logs concise']);

    // Per-item truncation + per-section item & char limits + FIFO eviction (newest preserved)
    const manyFacts = Array.from({ length: 60 }, (_, i) => `FACT_${String(i + 1).padStart(2, '0')}: ${'x'.repeat(150)}`);
    const budgeted = enforceAnchoredBudget({
      standing: ['S_OLD', 'S_NEW', 's_old', `LONG_RULE_${'y'.repeat(500)}`],
      decisions: [],
      facts: manyFacts,
      recent: 'R'.repeat(ANCHORED_SUMMARY_LIMITS.maxRecentChars + 500),
    });

    expect(budgeted.standing).toHaveLength(3);
    expect(budgeted.standing[2]!.length).toBeLessThanOrEqual(ANCHORED_SUMMARY_LIMITS.maxItemChars);
    expect(budgeted.facts.length).toBeLessThanOrEqual(ANCHORED_SUMMARY_LIMITS.maxItemsPerSection.facts);
    expect(budgeted.facts.at(-1)).toContain('FACT_60');
    expect(budgeted.facts.some((f) => f.includes('FACT_01'))).toBe(false);
    expect(budgeted.recent.length).toBeLessThanOrEqual(ANCHORED_SUMMARY_LIMITS.maxRecentChars);

    // Total budget enforcement evicts oldest items while keeping newest
    const huge = enforceAnchoredBudget({
      standing: Array.from({ length: 30 }, (_, i) => `ST_${i}_${'a'.repeat(300)}`),
      decisions: Array.from({ length: 30 }, (_, i) => `DC_${i}_${'b'.repeat(300)}`),
      facts: Array.from({ length: 45 }, (_, i) => `FC_${i}_${'c'.repeat(300)}`),
      recent: 'Z'.repeat(6_000),
    });
    const totalLen =
      huge.standing.join('\n').length +
      huge.decisions.join('\n').length +
      huge.facts.join('\n').length +
      huge.recent.length;
    expect(totalLen).toBeLessThanOrEqual(ANCHORED_SUMMARY_LIMITS.maxTotalChars);
    expect(huge.standing.at(-1)).toContain('ST_29');
  });

  it('maintains backward compatibility with legacy Markdown and plain-text summaries', async () => {
    const legacyMd = [
      '## 1. Standing User Rules & Preferences',
      '- Always write data under /srv/data/.',
      '## 2. Agreed Decisions & Rejected Options',
      'None',
      '## 3. Exact Facts, Accounts, Paths & IDs',
      '- Vault key: db/rokbot_app.',
      '## 7. Current Work & Next Step',
      '- Legacy checkpoint step.',
    ].join('\n');

    const parsed = parseAnchoredSummaryFromMarkdown(legacyMd);
    expect(parsed).toEqual({
      standing: ['Always write data under /srv/data/.'],
      decisions: [],
      facts: ['Vault key: db/rokbot_app.'],
      recent: '## 7. Current Work & Next Step\n- Legacy checkpoint step.',
    });

    // Unstructured plain text is NOT forced into 7-section parser
    expect(parseAnchoredSummaryFromMarkdown('Warm compaction summary ok.')).toBeNull();
    expect(parseAnchoredDeltaJson('Warm compaction summary ok.')).toBeNull();

    // Legacy Markdown + incremental JSON op promotes cleanly into anchoredSummary
    const promoted = mergeCompactionOutput({
      rawOutput: JSON.stringify({
        ops: [{ op: 'add', section: 'facts', text: 'API endpoint: https://api.example.com/v2' }],
        recent: '## 7. Current Work & Next Step\n- Migrated to anchored schema.',
      }),
      priorSummary: legacyMd,
    });
    expect(promoted.anchoredSummary).toEqual({
      standing: ['Always write data under /srv/data/.'],
      decisions: [],
      facts: ['Vault key: db/rokbot_app.', 'API endpoint: https://api.example.com/v2'],
      recent: '## 7. Current Work & Next Step\n- Migrated to anchored schema.',
    });

    // Offline fallback on legacy Markdown also preserves Sections 1-3 in anchoredSummary
    const fallbackFromLegacy = buildAnchoredFallbackResult({
      extractiveBody: '[Auto-compacted 5 entries]',
      priorSummary: legacyMd,
    });
    expect(fallbackFromLegacy.anchoredSummary?.standing).toEqual(['Always write data under /srv/data/.']);
    expect(fallbackFromLegacy.anchoredSummary?.facts).toEqual(['Vault key: db/rokbot_app.']);
    expect(fallbackFromLegacy.summary).toContain('[Auto-compacted 5 entries]');

    // Legacy plain-text injection in buildChatHistory works verbatim
    const { server, userId } = await createTestServer({ forceDemoLlm: true });
    const seed = server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'leg-1',
      role: 'user',
      content: 'old message',
      timestampMs: 1_700_000_000_000,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'context-compaction',
      id: 'cmp-leg-plain',
      summary: 'LEGACY_PLAIN_SUMMARY_TEXT',
      compactedThroughSeq: seed.seq,
      timestampMs: 1_700_000_001_000,
    });
    const agent = server.db.getAgentRecord('main')!;
    const msgs = server.kernel.history.buildChatHistory('main', agent, {
      role: 'parent',
      userId,
      pinSystemBaseline: true,
    });
    const sysCmpMsg = msgs.find((m) => m.role === 'system' && m.content.includes('Prior conversation summary'));
    expect(sysCmpMsg?.content).toContain('LEGACY_PLAIN_SUMMARY_TEXT');
  });

  it('persists anchoredSummary across consecutive auto, manual, slim, and overflow compactions and preserves KV prefix stability', async () => {
    const { server, userId, mock } = await createTestServer();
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

    // Turn batch 1 -> Compaction #1 (initial add ops)
    appendTurns(server, 'main', 1, 24, 'round1');
    const seenPrompts: string[] = [];
    let stage = 1;
    mock!.setScript((body) => {
      const promptText = String(body.messages.at(-1)?.content ?? '');
      seenPrompts.push(promptText);
      if (stage === 1) {
        return {
          text: JSON.stringify({
            ops: [
              { op: 'add', section: 'standing', text: 'Use /srv/data/ instead of /var/lib/.' },
              { op: 'add', section: 'decisions', text: 'Use pgvector for embeddings.' },
              { op: 'add', section: 'facts', text: 'DB user: rokbot_app, vault: db/rokbot_app.' },
            ],
            recent: '## 4. Recent Dated State & Open Tasks\n- Round 1 completed.',
          }),
        };
      }
      if (stage === 2) {
        return {
          text: JSON.stringify({
            ops: [],
            recent: '## 4. Recent Dated State & Open Tasks\n- Round 2 completed.',
          }),
        };
      }
      return {
        text: JSON.stringify({
          ops: [
            { op: 'supersede', section: 'facts', target: 'F1', text: 'DB user: rokbot_v2, vault: db/rokbot_v2.' },
            { op: 'add', section: 'standing', text: 'Keep replies under 5 lines.' },
          ],
          recent: '## 4. Recent Dated State & Open Tasks\n- Round 3 completed.',
        }),
      };
    });

    const cmp1 = await server.kernel.compactor.compactIfNeededAsync({
      agentId: 'main',
      ownerUserId: userId,
      estimatedTokens: 100_000,
      summaryThresholdTokens: 50_000,
      useLlm: true,
      streamSummaryFn: (p) => server.kernel.summaries.streamSummaryText(p),
    });
    expect(cmp1.compacted).toBe(true);
    const stored1 = server.db.getLatestActiveCompaction('main');
    expect(stored1?.anchoredSummary).toEqual({
      standing: ['Use /srv/data/ instead of /var/lib/.'],
      decisions: ['Use pgvector for embeddings.'],
      facts: ['DB user: rokbot_app, vault: db/rokbot_app.'],
      recent: '## 4. Recent Dated State & Open Tasks\n- Round 1 completed.',
    });

    // Compaction #2 (manual compactContext) with ops: [] -> Sections 1-3 carried verbatim without LLM rewriting!
    stage = 2;
    appendTurns(server, 'main', 25, 40, 'round2');
    const cmp2 = await server.kernel.compactContext('main');
    expect(cmp2.compacted).toBe(true);
    expect(seenPrompts.at(-1)).toContain('[S1] Use /srv/data/ instead of /var/lib/.');
    expect(seenPrompts.at(-1)).toContain('[F1] DB user: rokbot_app, vault: db/rokbot_app.');

    const stored2 = server.db.getLatestActiveCompaction('main');
    expect(stored2?.anchoredSummary?.standing).toEqual(stored1!.anchoredSummary!.standing);
    expect(stored2?.anchoredSummary?.decisions).toEqual(stored1!.anchoredSummary!.decisions);
    expect(stored2?.anchoredSummary?.facts).toEqual(stored1!.anchoredSummary!.facts);
    expect(stored2?.anchoredSummary?.recent).toContain('Round 2 completed.');

    // Compaction #3 (supersede F1 by tag + add standing)
    stage = 3;
    appendTurns(server, 'main', 41, 56, 'round3');
    const cmp3 = await server.kernel.compactContext('main');
    expect(cmp3.compacted).toBe(true);
    const stored3 = server.db.getLatestActiveCompaction('main');
    expect(stored3?.anchoredSummary).toEqual({
      standing: ['Use /srv/data/ instead of /var/lib/.', 'Keep replies under 5 lines.'],
      decisions: ['Use pgvector for embeddings.'],
      facts: ['DB user: rokbot_v2, vault: db/rokbot_v2.'],
      recent: '## 4. Recent Dated State & Open Tasks\n- Round 3 completed.',
    });

    // Verify WorkingStateProjector boundary is NOT polluted by anchoredSummary
    expect(server.kernel.workingState.get('main')).toEqual({
      touchedFiles: [],
      verifications: [],
      keyDecisions: [],
      activeConstraints: [],
    });

    // Verify chat-history injection format & KV-cache prefix stability between turns
    const agent = server.db.getAgentRecord('main')!;
    const h1 = server.kernel.history.buildChatHistory('main', agent, {
      role: 'parent',
      userId,
      pinSystemBaseline: true,
    });
    const h2 = server.kernel.history.buildChatHistory('main', agent, {
      role: 'parent',
      userId,
      pinSystemBaseline: true,
    });
    expect(h1).toEqual(h2);
    const summaryMsg = h1.find((m) => m.role === 'system' && m.content.startsWith('Prior conversation summary:'));
    expect(summaryMsg?.content).toContain(formatCompactionSummaryForInjection(stored3!));
    expect(summaryMsg?.content).toContain('## 1. Standing User Rules & Preferences');
    expect(summaryMsg?.content).toContain('Keep replies under 5 lines.');
    expect(summaryMsg?.content).toContain('rokbot_v2');

    // Static system prompt & cohort cache key exclude compaction summary system message
    const staticBefore = extractStaticSystemPrompt(h1);
    const staticWithoutCmp = extractStaticSystemPrompt(h1.filter((m) => m !== summaryMsg));
    expect(staticBefore).toBe(staticWithoutCmp);
    expect(computeCohortPromptCacheKey('main-model', staticBefore, { tenantKey: userId })).toBe(
      computeCohortPromptCacheKey('main-model', staticWithoutCmp, { tenantKey: userId }),
    );

    // Overflow compaction preserves priorAnchored when LLM returns ops: []
    const orchestrator = new SummarizationOrchestrator();
    const plan = prepareAutoCompactionPlan(server.db, 'main', 8);
    expect(plan.priorAnchored).toEqual(stored3!.anchoredSummary);
    const ovf = await compactMessagesInPlaceForOverflow({
      agentId: 'main',
      messages: [
        { role: 'system', content: 'Base system prompt' },
        { role: 'system', content: `Prior conversation summary:\n${renderAnchoredSummary(stored3!.anchoredSummary!)}` },
        { role: 'user', content: 'Turn A' },
        { role: 'assistant', content: 'Reply A' },
        { role: 'user', content: 'Turn B' },
      ],
      attempt: 1,
      summarizer: orchestrator,
      useLlm: true,
      priorSummary: stored3!.summary,
      priorAnchored: stored3!.anchoredSummary,
      streamSummaryFn: async () =>
        JSON.stringify({
          ops: [{ op: 'add', section: 'facts', text: 'Overflow preserved fact: port 18990.' }],
          recent: '## 7. Current Work & Next Step\n- Resumed after overflow.',
        }),
    });
    expect(ovf).not.toBeNull();
    expect(ovf!.anchoredSummary).toEqual({
      standing: ['Use /srv/data/ instead of /var/lib/.', 'Keep replies under 5 lines.'],
      decisions: ['Use pgvector for embeddings.'],
      facts: ['DB user: rokbot_v2, vault: db/rokbot_v2.', 'Overflow preserved fact: port 18990.'],
      recent: '## 7. Current Work & Next Step\n- Resumed after overflow.',
    });

    // Offline fallback in SummarizationOrchestrator also preserves priorAnchored
    const bgOrch = new SummarizationOrchestrator();
    const dummyEntries: SummarizableEntry[] = [
      { id: 'd1', kind: 'message', role: 'user', content: 'hello', timestampMs: 1 },
    ];
    const offlineRes = await bgOrch.summarizeNow({
      agentId: 'main',
      entries: dummyEntries,
      priorSummary: stored3!.summary,
      priorAnchored: stored3!.anchoredSummary,
      tokensBefore: 1200,
      useLlm: false,
    });
    expect(offlineRes.anchoredSummary?.standing).toEqual(stored3!.anchoredSummary!.standing);
    expect(offlineRes.anchoredSummary?.facts).toEqual(stored3!.anchoredSummary!.facts);
    expect(offlineRes.summary).toContain('Compacted 1 entries');
  });
});
