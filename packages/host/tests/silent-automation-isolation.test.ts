import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { registerPendingDeferredToolCommit, settlePendingDeferredToolCommit } from '../src/kernel/chat-history.js';
import { AutoCompactionController } from '../src/kernel/compaction.js';
import { ContextMaintenance } from '../src/kernel/context-maintenance.js';
import { MemoryExtractionController } from '../src/kernel/engine/memory-extractor.js';
import { HybridMemoryEngine } from '../src/kernel/engine/memory-engine.js';
import { SummarizationOrchestrator } from '../src/kernel/engine/summarization-orchestrator.js';
import { TurnStateHandle, TurnVerificationTracker } from '../src/kernel/engine/index.js';
import { ProviderError } from '../src/kernel/providers/index.js';
import { filterModelVisibleTranscriptEntries, loadModelVisibleActiveTranscript } from '../src/kernel/transcript-filter.js';
import { detectRecentSilentToolContagion, TurnDelivery } from '../src/kernel/turn-delivery.js';
import { runTurn } from '../src/kernel/turn-execution.js';
import { TurnGeneration, type TurnLifecycle } from '../src/kernel/turn-lifecycle.js';
import type { TurnOptions } from '../src/kernel/turn-options.js';
import { createTurnRetries } from '../src/kernel/turn-retry.js';
import { createTurnToolBatch } from '../src/kernel/turn-tool-batch.js';
import { createStepUsage } from '../src/kernel/turn-usage.js';
import { isReadOnlyTool } from '../src/kernel/tools/auto-review.js';
import { BUILTIN_PLUGIN_MAP } from '../src/plugins/catalog.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()!.stop().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeServer(): { server: HostServer; userId: string; agent: NonNullable<ReturnType<HostServer['db']['getAgentRecord']>> } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-silent-auto-'));
  tempDirs.push(dir);
  const server = createHostServer({
    port: 0,
    dataDir: dir,
    forceDemoLlm: true,
  });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  const userId = admin.id;
  const agent =
    server.db.getAgentRecord('main') ??
    server.db.createAgent({ id: 'main', ownerUserId: userId, name: 'Main Bot' });
  return { server, userId, agent };
}

function makeFakeTurnExecutionDeps(
  server: HostServer,
  runBotLoopImpl: (
    agentId: string,
    requestId: string,
    turnOpts?: TurnOptions,
  ) => Promise<{ input: number; output: number }>,
) {
  return {
    db: server.db,
    bus: server.bus,
    router: { resolveCandidates: () => [] },
    turns: { queued: () => 0 },
    pendingWorkLedger: {
      shuttingDown: false,
      requestIdFor: () => undefined,
      beginTurn: () => 'pwk-test',
      endTurn: () => {},
    },
    onboardingInFlight: new Set<string>(),
    groupTurns: {
      runGroupSpeakers: async (
        agent: { id: string },
        _userId: string,
        _promptText: string,
        requestId: string,
        _turn: TurnGeneration,
        _regen: string | undefined,
        turnOpts?: TurnOptions,
      ) => runBotLoopImpl(agent.id, requestId, turnOpts),
    },
    results: { hasActiveEntry: () => true },
    lastObservedContext: new Map(),
    compactor: { shouldCompact: () => false, compactIfNeededAsync: async () => ({ compacted: false }) },
    memoryExtractor: { flushBeforeCompaction: async () => {} },
    summaries: { streamSummaryText: async () => '' },
    runBotLoop: async (
      agent: { id: string },
      _speaker: { id: string },
      _userId: string,
      requestId: string,
      _turn: TurnGeneration,
      _isGroup: boolean,
      _regen: string | undefined,
      turnOpts?: TurnOptions,
    ) => runBotLoopImpl(agent.id, requestId, turnOpts),
    isAgentAlive: (id: string) => Boolean(server.db.getAgentRecord(id)),
    isAgentGoneForeignKeyError: () => false,
    syncActiveProgress: () => null,
    emitWebhookEvent: () => {},
    inspectContext: () => ({ usedTokens: 0 }),
    isDemoLlmMode: () => true,
    buildWarmCompactionPrefix: () => undefined,
    invalidateSentPrefixState: () => {},
  } as unknown as Parameters<typeof runTurn>[0];
}

function getLatestTurnEnded(server: HostServer, agentId: string): (TolerantTranscriptEntry & { contextExcluded?: boolean }) | undefined {
  const entries = server.db.getActiveTranscriptAfterSeq(agentId, 0, 500);
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]!.kind === 'turn-ended') {
      return entries[i] as TolerantTranscriptEntry & { contextExcluded?: boolean };
    }
  }
  return undefined;
}

describe('built-in plugin readOnlyHint + legacy DB fallback', () => {
  it('marks read-only vs mutating tools on agy-remote and coding-workbench even from legacy manifest_json', async () => {
    const { server } = makeServer();
    const agyManifest = BUILTIN_PLUGIN_MAP.get('agy-remote')!;
    const cwManifest = BUILTIN_PLUGIN_MAP.get('coding-workbench')!;

    // Strip readOnlyHint from persisted DB rows to simulate pre-upgrade legacy records.
    const legacyAgy = JSON.stringify({
      ...agyManifest,
      tools: (agyManifest.tools ?? []).map(({ readOnlyHint: _drop, ...rest }) => rest),
    });
    const legacyCw = JSON.stringify({
      ...cwManifest,
      tools: (cwManifest.tools ?? []).map(({ readOnlyHint: _drop, ...rest }) => rest),
    });
    const now = Date.now();
    server.db.db
      .prepare(
        `INSERT OR REPLACE INTO plugins
         (id, machine_id, name, description, icon, category, version, experimental, third_party, removable, enabled, available, running, has_ui, capabilities_json, manifest_json, config_json, source, created_at_ms, updated_at_ms)
         VALUES (?, 'local', ?, '', 'monitor', 'development', ?, 0, 0, 1, 1, 1, 1, 1, '[]', ?, '{}', 'builtin', ?, ?)`,
      )
      .run('agy-remote', 'Antigravity Remote', agyManifest.version, legacyAgy, now, now);
    server.db.db
      .prepare(
        `INSERT OR REPLACE INTO plugins
         (id, machine_id, name, description, icon, category, version, experimental, third_party, removable, enabled, available, running, has_ui, capabilities_json, manifest_json, config_json, source, created_at_ms, updated_at_ms)
         VALUES (?, 'local', ?, '', 'terminal', 'development', ?, 0, 0, 1, 1, 1, 1, 1, '[]', ?, '{}', 'builtin', ?, ?)`,
      )
      .run('coding-workbench', 'Coding Workbench', cwManifest.version, legacyCw, now, now);

    const runner = { db: server.db } as unknown as Parameters<typeof isReadOnlyTool>[0];

    expect(isReadOnlyTool(runner, 'main', 'plugin_agy_remote_read_conversation')).toBe(true);
    expect(isReadOnlyTool(runner, 'main', 'plugin_agy_remote_status')).toBe(true);
    expect(isReadOnlyTool(runner, 'main', 'plugin_agy_remote_projects')).toBe(true);
    expect(isReadOnlyTool(runner, 'main', 'plugin_agy_remote_conversations')).toBe(true);
    expect(isReadOnlyTool(runner, 'main', 'plugin_agy_remote_list_machines')).toBe(true);
    expect(isReadOnlyTool(runner, 'main', 'plugin_agy_remote_list_ports')).toBe(true);

    expect(isReadOnlyTool(runner, 'main', 'plugin_coding_workbench_read_thread')).toBe(true);
    expect(isReadOnlyTool(runner, 'main', 'plugin_coding_workbench_status')).toBe(true);
    expect(isReadOnlyTool(runner, 'main', 'plugin_coding_workbench_list_machines')).toBe(true);
    expect(isReadOnlyTool(runner, 'main', 'plugin_coding_workbench_projects')).toBe(true);
    expect(isReadOnlyTool(runner, 'main', 'plugin_coding_workbench_threads')).toBe(true);
    expect(isReadOnlyTool(runner, 'main', 'plugin_coding_workbench_get_diff')).toBe(true);

    expect(isReadOnlyTool(runner, 'main', 'plugin_agy_remote_send_message')).toBe(false);
    expect(isReadOnlyTool(runner, 'main', 'plugin_agy_remote_watch')).toBe(false);
    expect(isReadOnlyTool(runner, 'main', 'plugin_coding_workbench_start_task')).toBe(false);
    expect(isReadOnlyTool(runner, 'main', 'plugin_coding_workbench_send_message')).toBe(false);
    expect(isReadOnlyTool(runner, 'main', 'plugin_coding_workbench_respond_approval')).toBe(false);
    expect(isReadOnlyTool(runner, 'main', 'plugin_coding_workbench_watch')).toBe(false);
  });
});

describe('transcript-filter safety guards and pre-window filtering', () => {
  it('removes kickoff-* rows and contextExcluded turns while protecting user/visible entries', () => {
    const entries: TolerantTranscriptEntry[] = [
      { id: 'u1', seq: 1, kind: 'message', role: 'user', content: 'hi', timestampMs: 1 },
      { id: 'kickoff-1', seq: 2, kind: 'send-message', message: { content: 'Working...' }, timestampMs: 2 },
      // Excluded silent automation turn
      { id: 'ts-auto', seq: 3, kind: 'turn-started', requestId: 'req-auto', timestampMs: 3 },
      { id: 'tc-auto', seq: 4, kind: 'tool-call', requestId: 'req-auto', toolCallId: 'c1', name: 'plugin_agy_remote_status', input: {}, timestampMs: 4 },
      { id: 'tr-auto', seq: 5, kind: 'tool-result', requestId: 'req-auto', toolCallId: 'c1', output: 'ok', isError: false, timestampMs: 5 },
      { id: 'te-auto', seq: 6, kind: 'turn-ended', requestId: 'req-auto', status: 'completed', contextExcluded: true, timestampMs: 6 } as TolerantTranscriptEntry,
      // Safety guards: each shares requestId with a contextExcluded turn-ended and must NOT be dropped
      { id: 'u-guard', seq: 7, kind: 'message', role: 'user', requestId: 'req-user', content: 'keep me', timestampMs: 7 },
      { id: 'te-user', seq: 8, kind: 'turn-ended', requestId: 'req-user', status: 'completed', contextExcluded: true, timestampMs: 8 } as TolerantTranscriptEntry,
      { id: 'sm-guard', seq: 9, kind: 'send-message', requestId: 'req-reply', message: { content: 'visible reply' }, timestampMs: 9 },
      { id: 'te-reply', seq: 10, kind: 'turn-ended', requestId: 'req-reply', status: 'completed', contextExcluded: true, timestampMs: 10 } as TolerantTranscriptEntry,
      { id: 'card-guard', seq: 11, kind: 'render-card', requestId: 'req-card', timestampMs: 11 } as TolerantTranscriptEntry,
      { id: 'te-card', seq: 12, kind: 'turn-ended', requestId: 'req-card', status: 'completed', contextExcluded: true, timestampMs: 12 } as TolerantTranscriptEntry,
      { id: 'att-guard', seq: 13, kind: 'user-attachment', requestId: 'req-att', file_path: '/tmp/a.png', timestampMs: 13 } as TolerantTranscriptEntry,
      { id: 'te-att', seq: 14, kind: 'turn-ended', requestId: 'req-att', status: 'completed', contextExcluded: true, timestampMs: 14 } as TolerantTranscriptEntry,
      { id: 'vc-guard', seq: 15, kind: 'voice-call', requestId: 'req-vc', summary: 'call', timestampMs: 15 } as TolerantTranscriptEntry,
      { id: 'te-vc', seq: 16, kind: 'turn-ended', requestId: 'req-vc', status: 'completed', contextExcluded: true, timestampMs: 16 } as TolerantTranscriptEntry,
    ];

    const keptIds = filterModelVisibleTranscriptEntries(entries).map((e) => e.id);
    expect(keptIds).not.toContain('kickoff-1');
    expect(keptIds).not.toContain('ts-auto');
    expect(keptIds).not.toContain('tc-auto');
    expect(keptIds).not.toContain('tr-auto');
    expect(keptIds).not.toContain('te-auto');

    expect(keptIds).toContain('u1');
    expect(keptIds).toContain('u-guard');
    expect(keptIds).toContain('sm-guard');
    expect(keptIds).toContain('card-guard');
    expect(keptIds).toContain('att-guard');
    expect(keptIds).toContain('vc-guard');
  });

  it('prevents kickoff-* and contextExcluded rows from evicting real turns at the window boundary', async () => {
    const { server, agent } = makeServer();

    for (let i = 1; i <= 10; i += 1) {
      server.db.appendTranscriptEntry(agent.id, {
        id: `real-${i}`,
        kind: 'message',
        role: i % 2 === 1 ? 'user' : 'assistant',
        content: `real message ${i}`,
        timestampMs: i,
      });
    }
    // Append 12 noise rows (kickoffs + excluded automation turns) after real turns.
    for (let i = 1; i <= 4; i += 1) {
      server.db.appendTranscriptEntry(agent.id, {
        id: `kickoff-noise-${i}`,
        kind: 'send-message',
        message: { content: 'On it...' },
        timestampMs: 100 + i,
      });
      const reqId = `req-silent-${i}`;
      server.db.appendTranscriptEntry(agent.id, {
        id: `ts-silent-${i}`,
        kind: 'turn-started',
        requestId: reqId,
        timestampMs: 200 + i * 10,
      });
      server.db.appendTranscriptEntry(agent.id, {
        id: `tc-silent-${i}`,
        kind: 'tool-call',
        requestId: reqId,
        toolCallId: `c-silent-${i}`,
        name: 'plugin_agy_remote_status',
        input: {},
        timestampMs: 201 + i * 10,
      });
      server.db.appendTranscriptEntry(agent.id, {
        id: `tr-silent-${i}`,
        kind: 'tool-result',
        requestId: reqId,
        toolCallId: `c-silent-${i}`,
        output: 'ok',
        isError: false,
        timestampMs: 202 + i * 10,
      });
      server.db.appendTranscriptEntry(agent.id, {
        id: `te-silent-${i}`,
        kind: 'turn-ended',
        requestId: reqId,
        status: 'completed',
        contextExcluded: true,
        timestampMs: 203 + i * 10,
      } as TolerantTranscriptEntry);
    }

    const visible = loadModelVisibleActiveTranscript(server.db, agent.id, 0, 10, {
      excludeTurnMarkers: true,
    });
    expect(visible.map((e) => e.id)).toEqual([
      'real-1', 'real-2', 'real-3', 'real-4', 'real-5',
      'real-6', 'real-7', 'real-8', 'real-9', 'real-10',
    ]);
  });
});

describe('silent read-only automation isolation in runTurn + history', () => {
  it('marks silent read-only DM automation contextExcluded=true, preserves chat history & sentPrefixState, and avoids contagion', async () => {
    const { server, agent, userId } = makeServer();

    server.db.appendTranscriptEntry(agent.id, {
      id: 'u-1',
      kind: 'message',
      role: 'user',
      content: 'Let us keep our release checklist crisp.',
      timestampMs: 1_000,
    });
    server.db.appendTranscriptEntry(agent.id, {
      id: 'sm-1',
      kind: 'send-message',
      message: { content: 'Got it, checklist ready.' },
      timestampMs: 2_000,
    });

    const historyBefore = server.kernel.buildChatHistory(agent.id, agent, {
      userId,
      role: 'parent',
      pinSystemBaseline: true,
      includeUserTimestamps: true,
    });
    const sentPrefixBefore = JSON.stringify(historyBefore);

    const deps = makeFakeTurnExecutionDeps(server, async (agentId, requestId, turnOpts) => {
      server.db.appendTranscriptEntry(agentId, {
        id: `kickoff-${requestId}`,
        kind: 'send-message',
        requestId,
        message: { content: 'Checking status...' },
        timestampMs: Date.now(),
      });
      server.db.appendTranscriptEntry(agentId, {
        id: `tc-${requestId}`,
        kind: 'tool-call',
        requestId,
        toolCallId: `call-${requestId}`,
        name: 'plugin_agy_remote_status',
        input: {},
        timestampMs: Date.now(),
      });
      server.db.appendTranscriptEntry(agentId, {
        id: `tr-${requestId}`,
        kind: 'tool-result',
        requestId,
        toolCallId: `call-${requestId}`,
        output: JSON.stringify({ runningTasks: [] }),
        isError: false,
        timestampMs: Date.now(),
      });
      if (turnOpts?.turnOutcome) turnOpts.turnOutcome.allToolsReadOnly = true;
      return { input: 50, output: 10 };
    });

    const turn = new TurnGeneration(() => {});
    turn.start();
    await runTurn(deps, turn, agent.id, userId, 'poll status', undefined, {
      role: 'automation',
      hiddenPrompt: 'Quietly check status; do not notify if idle.',
      proactiveTurn: true,
    });

    const ended = getLatestTurnEnded(server, agent.id);
    expect(ended?.contextExcluded).toBe(true);

    // Raw SQLite transcript retains the full audit record.
    const raw = server.db.getActiveTranscriptAfterSeq(agent.id, 0, 500);
    expect(raw.some((e) => e.kind === 'tool-call' && (e as { name?: string }).name === 'plugin_agy_remote_status')).toBe(true);

    // Model-visible chat history is byte-for-byte unchanged and shows no silent-tool contagion.
    const historyAfter = server.kernel.buildChatHistory(agent.id, agent, {
      userId,
      role: 'parent',
      pinSystemBaseline: true,
      includeUserTimestamps: true,
    });
    expect(JSON.stringify(historyAfter)).toBe(sentPrefixBefore);
    expect(detectRecentSilentToolContagion(historyAfter).shouldReinforce).toBe(false);
  });

  it('does NOT exclude automations with visible reply, mutating tool, group chat, missing hiddenPrompt, render-card, or pending approval', async () => {
    const { server, agent, userId } = makeServer();

    const runCase = async (
      targetAgentId: string,
      opts: TurnOptions,
      setup: (agentId: string, requestId: string) => void,
      allToolsReadOnly: boolean,
    ) => {
      const deps = makeFakeTurnExecutionDeps(server, async (aid, reqId, tOpts) => {
        setup(aid, reqId);
        if (tOpts?.turnOutcome) tOpts.turnOutcome.allToolsReadOnly = allToolsReadOnly;
        return { input: 10, output: 5 };
      });
      const turn = new TurnGeneration(() => {});
      turn.start();
      await runTurn(deps, turn, targetAgentId, userId, 'automation prompt', undefined, opts);
      return getLatestTurnEnded(server, targetAgentId);
    };

    // 1. Visible SendToUser reply
    const withReply = await runCase(
      agent.id,
      { role: 'automation', hiddenPrompt: 'check' },
      (aid, reqId) => {
        server.db.appendTranscriptEntry(aid, {
          id: `sm-${reqId}`,
          kind: 'send-message',
          requestId: reqId,
          message: { content: 'Alert: build failed!' },
          timestampMs: Date.now(),
        });
      },
      true,
    );
    expect(withReply?.contextExcluded).toBeUndefined();

    // 2. Mutating tool (e.g. UpdateRoutine / box_write_file / box_exec / plugin_agy_remote_send_message)
    for (const toolName of ['UpdateRoutine', 'box_write_file', 'box_exec', 'plugin_agy_remote_send_message']) {
      const mutated = await runCase(
        agent.id,
        { role: 'automation', hiddenPrompt: 'check' },
        (aid, reqId) => {
          server.db.appendTranscriptEntry(aid, {
            id: `tc-${toolName}-${reqId}`,
            kind: 'tool-call',
            requestId: reqId,
            toolCallId: `c-${reqId}`,
            name: toolName,
            input: {},
            timestampMs: Date.now(),
          });
        },
        false,
      );
      expect(mutated?.contextExcluded).toBeUndefined();
    }

    // 3. Webhook automation without hiddenPrompt
    const webhook = await runCase(
      agent.id,
      { role: 'automation' },
      () => {},
      true,
    );
    expect(webhook?.contextExcluded).toBeUndefined();

    // 4. Pending approval
    const withApproval = await runCase(
      agent.id,
      { role: 'automation', hiddenPrompt: 'check' },
      (aid, reqId) => {
        const tc = server.db.appendTranscriptEntry(aid, {
          id: `tc-app-${reqId}`,
          kind: 'tool-call',
          requestId: reqId,
          toolCallId: `c-${reqId}`,
          name: 'plugin_agy_remote_status',
          input: {},
          timestampMs: Date.now(),
        });
        server.db.db
          .prepare(
            `INSERT INTO approvals (id, agent_id, entry_id, approval_type, status, created_at_ms)
             VALUES (?, ?, ?, 'local-tool-permission', 'pending', ?)`,
          )
          .run(`app-${reqId}`, aid, tc.id, Date.now());
      },
      true,
    );
    expect(withApproval?.contextExcluded).toBeUndefined();

    // 5. Render card
    const withCard = await runCase(
      agent.id,
      { role: 'automation', hiddenPrompt: 'check' },
      (aid, reqId) => {
        server.db.appendTranscriptEntry(aid, {
          id: `rc-${reqId}`,
          kind: 'render-card',
          requestId: reqId,
          timestampMs: Date.now(),
        } as TolerantTranscriptEntry);
      },
      true,
    );
    expect(withCard?.contextExcluded).toBeUndefined();

    // 6. Group routine
    server.db.insertAgent(
      { ...agent, id: 'ops-room', name: 'Ops Room', isActive: false, isGroup: true },
      [agent.id],
    );
    const groupRun = await runCase(
      'ops-room',
      { role: 'automation', hiddenPrompt: 'group check' },
      () => {},
      true,
    );
    expect(groupRun?.contextExcluded).toBeUndefined();
  });
});

describe('compaction and memory extraction exclude kickoffs and silent automations', () => {
  it('omits kickoff-* and contextExcluded entries from compaction summaries', async () => {
    const { server, agent } = makeServer();
    const bus = new EventBus();
    const compactor = new AutoCompactionController(server.db, bus);

    for (let i = 1; i <= 10; i += 1) {
      server.db.appendTranscriptEntry(agent.id, {
        id: `m-${i}`,
        kind: 'message',
        role: i % 2 === 1 ? 'user' : 'assistant',
        content: `REAL_CONTENT_${i}`,
        timestampMs: i,
      });
    }
    server.db.appendTranscriptEntry(agent.id, {
      id: 'kickoff-secret',
      kind: 'send-message',
      message: { content: 'KICKOFF_LEAK_MARKER' },
      timestampMs: 20,
    });
    server.db.appendTranscriptEntry(agent.id, {
      id: 'm-auto-leak',
      kind: 'message',
      role: 'assistant',
      requestId: 'req-silent-cmp',
      content: 'SILENT_AUTO_LEAK_MARKER',
      timestampMs: 21,
    });
    server.db.appendTranscriptEntry(agent.id, {
      id: 'te-auto-leak',
      kind: 'turn-ended',
      requestId: 'req-silent-cmp',
      status: 'completed',
      contextExcluded: true,
      timestampMs: 22,
    } as TolerantTranscriptEntry);
    // Keep-recent tail so earlier entries get summarized.
    for (let i = 11; i <= 20; i += 1) {
      server.db.appendTranscriptEntry(agent.id, {
        id: `m-${i}`,
        kind: 'message',
        role: i % 2 === 1 ? 'user' : 'assistant',
        content: `TAIL_CONTENT_${i}`,
        timestampMs: 100 + i,
      });
    }

    const res = compactor.compactIfNeeded({
      agentId: agent.id,
      ownerUserId: agent.ownerUserId,
      estimatedTokens: 200_000,
      summaryThresholdTokens: 50_000,
      keepRecentEntries: 8,
    });
    expect(res.compacted).toBe(true);
    const cmp = server.db.getLatestActiveCompaction(agent.id);
    expect(cmp?.summary).toContain('REAL_CONTENT_1');
    expect(cmp?.summary).not.toContain('KICKOFF_LEAK_MARKER');
    expect(cmp?.summary).not.toContain('SILENT_AUTO_LEAK_MARKER');
  });

  it('excludes kickoff-* and contextExcluded entries from memory extraction while advancing cursor past them', async () => {
    const { server, agent } = makeServer();
    const bus = new EventBus();
    const memoryEngine = new HybridMemoryEngine(server.db);
    const streamMemoryLlmFn = vi.fn(async () => '{"operations":[]}');
    const extractor = new MemoryExtractionController({
      db: server.db,
      bus,
      memoryEngine,
      streamMemoryLlmFn,
      isDemoLlmMode: () => false,
      getVaultPlaintexts: () => [],
    });

    server.db.appendTranscriptEntry(agent.id, {
      id: 'mem-u1',
      kind: 'message',
      role: 'user',
      content: 'Please remember I prefer concise summaries in Chinese.',
      timestampMs: 1,
    });
    server.db.appendTranscriptEntry(agent.id, {
      id: 'kickoff-mem',
      kind: 'send-message',
      message: { content: 'MEM_KICKOFF_LEAK_MARKER' },
      timestampMs: 2,
    });
    server.db.appendTranscriptEntry(agent.id, {
      id: 'mem-auto-leak',
      kind: 'message',
      role: 'assistant',
      requestId: 'req-silent-mem',
      content: 'MEM_SILENT_AUTO_LEAK_MARKER',
      timestampMs: 3,
    });
    const lastEntry = server.db.appendTranscriptEntry(agent.id, {
      id: 'te-silent-mem',
      kind: 'turn-ended',
      requestId: 'req-silent-mem',
      status: 'completed',
      contextExcluded: true,
      timestampMs: 4,
    } as TolerantTranscriptEntry);

    await extractor.extractIncrementalForAgent(agent.id, { force: true, source: 'manual_extract' });
    expect(streamMemoryLlmFn).toHaveBeenCalledTimes(1);
    const sentPrompt = (streamMemoryLlmFn.mock.calls[0]![0] as { userPrompt: string }).userPrompt;
    expect(sentPrompt).toContain('concise summaries in Chinese');
    expect(sentPrompt).not.toContain('MEM_KICKOFF_LEAK_MARKER');
    expect(sentPrompt).not.toContain('MEM_SILENT_AUTO_LEAK_MARKER');
    expect(server.db.getMemoryExtractionCursor(agent.id).lastExtractedSeq).toBe(lastEntry.seq);

    // Next batch contains ONLY excluded rows; cursor must still advance past them.
    server.db.appendTranscriptEntry(agent.id, {
      id: 'kickoff-only',
      kind: 'send-message',
      message: { content: 'ONLY_KICKOFF' },
      timestampMs: 10,
    });
    const onlyAutoEnd = server.db.appendTranscriptEntry(agent.id, {
      id: 'te-only-auto',
      kind: 'turn-ended',
      requestId: 'req-only-auto',
      status: 'completed',
      contextExcluded: true,
      timestampMs: 11,
    } as TolerantTranscriptEntry);
    await extractor.extractIncrementalForAgent(agent.id, { force: true, source: 'manual_extract' });
    expect(streamMemoryLlmFn).toHaveBeenCalledTimes(1);
    expect(server.db.getMemoryExtractionCursor(agent.id).lastExtractedSeq).toBe(onlyAutoEnd.seq);
  });
});

describe('P1 regression tests (window alignment, forward memory scan, compaction, overflow, deferred tools, kickoff echo)', () => {
  it('P1 #3a: keeps identical stride window start & count with 5,000 real entries + 1 excluded kickoff', () => {
    const { server, agent } = makeServer();

    const insertReal = server.db.db.prepare(
      `INSERT INTO transcript_entries (id, agent_id, seq, kind, timestamp_ms, branched, payload_json)
       VALUES (?, ?, ?, 'message', ?, 0, ?)`,
    );
    const seed = server.db.db.transaction(() => {
      for (let i = 1; i <= 5000; i += 1) {
        const payload = JSON.stringify({
          id: `r-${i}`,
          seq: i,
          kind: 'message',
          role: i % 2 === 1 ? 'user' : 'assistant',
          content: `real ${i}`,
          timestampMs: i,
        });
        insertReal.run(`r-${i}`, agent.id, i, i, payload);
      }
    });
    seed();

    const before = loadModelVisibleActiveTranscript(server.db, agent.id, 0, 600, {
      windowStride: 160,
      excludeTurnMarkers: true,
    });
    expect(before.length).toBe(520);
    expect(before[0]?.seq).toBe(4481);

    // Append 1 excluded kickoff row past the 5,000-row cap.
    server.db.appendTranscriptEntry(agent.id, {
      id: 'kickoff-after-5000',
      kind: 'send-message',
      message: { content: 'On it...' },
      timestampMs: 9999,
    });

    const after = loadModelVisibleActiveTranscript(server.db, agent.id, 0, 600, {
      windowStride: 160,
      excludeTurnMarkers: true,
    });
    expect(after.length).toBe(before.length);
    expect(after[0]?.seq).toBe(before[0]?.seq);
    expect(after[after.length - 1]?.seq).toBe(5000);
  });

  it('P1 #3b: still returns real visible history when >5,000 excluded rows follow it', () => {
    const { server, agent } = makeServer();

    server.db.appendTranscriptEntry(agent.id, {
      id: 'real-anchor-1',
      kind: 'message',
      role: 'user',
      content: 'Important earlier message',
      timestampMs: 1,
    });
    server.db.appendTranscriptEntry(agent.id, {
      id: 'real-anchor-2',
      kind: 'message',
      role: 'assistant',
      content: 'Important earlier reply',
      timestampMs: 2,
    });

    const insertRow = server.db.db.prepare(
      `INSERT INTO transcript_entries (id, agent_id, seq, kind, timestamp_ms, branched, request_id, payload_json)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
    );
    const seedExcluded = server.db.db.transaction(() => {
      let seq = 3;
      for (let i = 1; i <= 1300; i += 1) {
        const reqId = `req-ex-${i}`;
        insertRow.run(`ts-ex-${i}`, agent.id, seq, 'turn-started', seq, reqId, JSON.stringify({ id: `ts-ex-${i}`, seq, kind: 'turn-started', requestId: reqId, timestampMs: seq }));
        seq += 1;
        insertRow.run(`tc-ex-${i}`, agent.id, seq, 'tool-call', seq, reqId, JSON.stringify({ id: `tc-ex-${i}`, seq, kind: 'tool-call', requestId: reqId, toolCallId: `c-${i}`, name: 'plugin_agy_remote_status', input: {}, timestampMs: seq }));
        seq += 1;
        insertRow.run(`tr-ex-${i}`, agent.id, seq, 'tool-result', seq, reqId, JSON.stringify({ id: `tr-ex-${i}`, seq, kind: 'tool-result', requestId: reqId, toolCallId: `c-${i}`, output: 'ok', isError: false, timestampMs: seq }));
        seq += 1;
        insertRow.run(`te-ex-${i}`, agent.id, seq, 'turn-ended', seq, reqId, JSON.stringify({ id: `te-ex-${i}`, seq, kind: 'turn-ended', requestId: reqId, status: 'completed', contextExcluded: true, timestampMs: seq }));
        seq += 1;
      }
    });
    seedExcluded();

    const visible = loadModelVisibleActiveTranscript(server.db, agent.id, 0, 200, {
      excludeTurnMarkers: true,
    });
    expect(visible.map((e) => e.id)).toEqual(['real-anchor-1', 'real-anchor-2']);
  });

  it('P1 #4: memory extraction pages forward and extracts seq 1 buried under 15 silent 4-entry automations', async () => {
    const { server, agent } = makeServer();
    const bus = new EventBus();
    const memoryEngine = new HybridMemoryEngine(server.db);
    const streamMemoryLlmFn = vi.fn(async () => '{"operations":[]}');
    const extractor = new MemoryExtractionController({
      db: server.db,
      bus,
      memoryEngine,
      streamMemoryLlmFn,
      isDemoLlmMode: () => false,
      getVaultPlaintexts: () => [],
    });

    server.db.appendTranscriptEntry(agent.id, {
      id: 'mem-seq-1',
      kind: 'message',
      role: 'user',
      content: 'Remember that I always deploy from release branches.',
      timestampMs: 1,
    });

    let lastSeq = 1;
    for (let i = 1; i <= 15; i += 1) {
      const reqId = `req-bury-${i}`;
      server.db.appendTranscriptEntry(agent.id, { id: `ts-b-${i}`, kind: 'turn-started', requestId: reqId, timestampMs: i * 10 });
      server.db.appendTranscriptEntry(agent.id, { id: `tc-b-${i}`, kind: 'tool-call', requestId: reqId, toolCallId: `cb-${i}`, name: 'plugin_agy_remote_status', input: {}, timestampMs: i * 10 + 1 });
      server.db.appendTranscriptEntry(agent.id, { id: `tr-b-${i}`, kind: 'tool-result', requestId: reqId, toolCallId: `cb-${i}`, output: 'ok', isError: false, timestampMs: i * 10 + 2 });
      const end = server.db.appendTranscriptEntry(agent.id, {
        id: `te-b-${i}`,
        kind: 'turn-ended',
        requestId: reqId,
        status: 'completed',
        contextExcluded: true,
        timestampMs: i * 10 + 3,
      } as TolerantTranscriptEntry);
      lastSeq = end.seq!;
    }

    await extractor.extractIncrementalForAgent(agent.id, { force: true, source: 'manual_extract' });
    expect(streamMemoryLlmFn).toHaveBeenCalledTimes(1);
    const sentPrompt = (streamMemoryLlmFn.mock.calls[0]![0] as { userPrompt: string }).userPrompt;
    expect(sentPrompt).toContain('always deploy from release branches');
    expect(server.db.getMemoryExtractionCursor(agent.id).lastExtractedSeq).toBe(lastSeq);
  });

  it('P1 #5: manual compactContext filters before capping, skips empty checkpoints, preserves prior summary, and fences concurrent messages', async () => {
    const { server, agent } = makeServer();
    const bus = new EventBus();
    const summarizer = new SummarizationOrchestrator();
    let resolveSummary!: (text: string) => void;
    let summaryStarted!: () => void;
    const summaryStartedPromise = new Promise<void>((res) => { summaryStarted = res; });
    const summaryInputs: Array<Array<{ content?: unknown }>> = [];

    const deps = {
      db: server.db,
      bus,
      router: { resolveCandidates: () => [] },
      tools: { getToolsForAgent: () => [] },
      history: {
        getEffectiveActivatedTools: () => new Set<string>(),
        getDeferredPartitionOptions: () => ({ enabled: false }),
        buildExtraRuntimeSections: () => [],
        buildWarmCompactionPrefix: () => undefined,
      },
      prompts: { assemble: () => ({ prompt: 'sys' }) },
      resolvePromptBoxEnv: () => ({}),
      observations: {
        lastObservedContext: new Map(),
        lastObservedWorkerContext: new Map(),
        lastForkParityByAgent: new Map(),
        lastMicroCompactionByAgent: new Map(),
      },
      workerActivity: { lastStickyWorkerByConv: new Map() },
      delegation: { getRecentStickyWorker: () => null },
      workerResourceLock: { release: () => {} },
      subagents: {
        getSubagent: () => undefined,
        abortSubagent: () => {},
        listSubagents: () => [],
        listRunningForConversation: () => [],
      },
      compactTimestamps: {
        run: <T>(_agentId: string, fn: (now: number, record: () => void) => Promise<T>) =>
          fn(Date.now(), () => {}),
      },
      interruptAgentRun: () => {},
      memoryExtractor: { flushBeforeCompaction: async () => {} },
      summarizer,
      summaries: {
        streamSummaryText: async (p: { transcriptText: string }) => {
          summaryInputs.push([{ content: p.transcriptText }]);
          summaryStarted();
          return new Promise<string>((res) => { resolveSummary = res; });
        },
      },
      isDemoLlmMode: () => false,
      invalidateSentPrefixState: () => {},
    } as unknown as ConstructorParameters<typeof ContextMaintenance>[0];

    const maintenance = new ContextMaintenance(deps);

    // Seed prior checkpoint + 1 real message + 125 silent 4-entry polls (500 raw excluded rows).
    server.db.appendTranscriptEntry(agent.id, {
      id: 'cmp-prev',
      kind: 'context-compaction',
      summary: 'PRIOR_SUMMARY_MARKER',
      isSummary: true,
      compactedThroughSeq: 1,
      timestampMs: 1,
    } as TolerantTranscriptEntry);
    const realEntry = server.db.appendTranscriptEntry(agent.id, {
      id: 'real-before-polls',
      kind: 'message',
      role: 'user',
      content: 'REAL_MSG_BEFORE_125_POLLS',
      timestampMs: 2,
    });
    for (let i = 1; i <= 125; i += 1) {
      const reqId = `req-poll-${i}`;
      server.db.appendTranscriptEntry(agent.id, { id: `ts-p-${i}`, kind: 'turn-started', requestId: reqId, timestampMs: 100 + i * 10 });
      server.db.appendTranscriptEntry(agent.id, { id: `tc-p-${i}`, kind: 'tool-call', requestId: reqId, toolCallId: `cp-${i}`, name: 'plugin_agy_remote_status', input: {}, timestampMs: 101 + i * 10 });
      server.db.appendTranscriptEntry(agent.id, { id: `tr-p-${i}`, kind: 'tool-result', requestId: reqId, toolCallId: `cp-${i}`, output: 'POLL_NOISE_MARKER', isError: false, timestampMs: 102 + i * 10 });
      server.db.appendTranscriptEntry(agent.id, { id: `te-p-${i}`, kind: 'turn-ended', requestId: reqId, status: 'completed', contextExcluded: true, timestampMs: 103 + i * 10 } as TolerantTranscriptEntry);
    }

    const compactPromise = maintenance.compactContext(agent.id, true);
    await Promise.race([
      summaryStartedPromise,
      compactPromise.then(() => { throw new Error('compactContext resolved before summary started'); }),
    ]);

    // Admit a concurrent user message while async summarization is in flight.
    const concurrentEntry = server.db.appendTranscriptEntry(agent.id, {
      id: 'concurrent-user-msg',
      kind: 'message',
      role: 'user',
      content: 'CONCURRENT_NEW_MESSAGE',
      timestampMs: 99999,
    });

    resolveSummary('PRIOR_SUMMARY_MARKER\nCompacted REAL_MSG_BEFORE_125_POLLS.');
    const res = await compactPromise;
    expect(res.compacted).toBe(true);
    expect(String(summaryInputs[0]![0]!.content)).toContain('PRIOR_SUMMARY_MARKER');
    expect(String(summaryInputs[0]![0]!.content)).toContain('REAL_MSG_BEFORE_125_POLLS');
    expect(String(summaryInputs[0]![0]!.content)).not.toContain('POLL_NOISE_MARKER');

    const latestCmp = server.db.getLatestActiveCompaction(agent.id);
    expect(latestCmp?.compactedThroughSeq).toBe(realEntry.seq);
    expect(latestCmp?.summary).toContain('PRIOR_SUMMARY_MARKER');

    // Concurrent message MUST remain visible after the checkpoint boundary.
    const afterCmp = loadModelVisibleActiveTranscript(server.db, agent.id, latestCmp!.compactedThroughSeq!, 100, {
      excludeTurnMarkers: true,
    });
    expect(afterCmp.some((e) => e.id === concurrentEntry.id)).toBe(true);

    // Compacting when only excluded rows exist after the checkpoint must skip creating a checkpoint.
    server.db.appendTranscriptEntry(agent.id, {
      id: 'cmp-empty-check',
      kind: 'context-compaction',
      summary: 'KEEP_ME',
      isSummary: true,
      compactedThroughSeq: concurrentEntry.seq,
      timestampMs: 100000,
    } as TolerantTranscriptEntry);
    server.db.appendTranscriptEntry(agent.id, {
      id: 'kickoff-only-after',
      kind: 'send-message',
      message: { content: 'only kickoff' },
      timestampMs: 100001,
    });
    const emptyRes = await maintenance.compactContext(agent.id, true);
    expect(emptyRes.compacted).toBe(false);
    expect(server.db.getLatestActiveCompaction(agent.id)?.summary).toBe('KEEP_ME');
  });

  it('P1 #6: overflow recovery in a hidden automation turn stays turn-local and never corrupts parent prefix state', async () => {
    const { server, agent, userId } = makeServer();
    const invalidateSentPrefixState = vi.fn();
    const setSentPrefixState = vi.fn();
    const setLastRequestFingerprint = vi.fn();
    const messages = [
      { role: 'system' as const, content: 'sys' },
      { role: 'user' as const, content: 'OLD_REAL_MESSAGE '.repeat(200) },
      { role: 'assistant' as const, content: 'OLD_REAL_REPLY '.repeat(200) },
      { role: 'user' as const, content: 'HIDDEN_AUTO_PROMPT_SECRET '.repeat(200) },
    ];

    const retries = createTurnRetries(
      {
        db: server.db,
        bus: server.bus,
        turnSteer: {} as never,
        history: { isCompanionOrConciseBot: () => false } as never,
        summaries: { streamSummaryText: async () => '' } as never,
        summarizer: new SummarizationOrchestrator(),
        backgroundJobs: { listJobs: () => [] } as never,
        listSubagents: () => [],
        isDemoLlmMode: () => true,
        invalidateSentPrefixState,
      },
      {
        conversation: agent,
        speaker: agent,
        turnOpts: { role: 'automation', hiddenPrompt: 'HIDDEN_AUTO_PROMPT_SECRET' },
        signal: new AbortController().signal,
        messages,
        turnToolNamesUsed: [],
        addReminder: (m) => messages.push(m),
        steerHandle: null,
        turnState: new TurnStateHandle({ maxSteps: 10 }),
        delivery: new TurnDelivery({} as TurnLifecycle, agent.id, true),
        verificationTracker: new TurnVerificationTracker(),
        isHiddenTurn: true,
        isSilenceAllowedTurn: true,
      },
    );

    const compacted = await retries.tryOverflow(
      new ProviderError('context_length_exceeded', 400, false, 'prov-1', { code: 'context_length_exceeded' }),
      'prompt is too long',
      {
        providerId: 'prov-1',
        profileId: 'prof-1',
        model: 'test-model',
        effort: 'default',
        contextWindowTokens: 128_000,
        summaryThresholdTokens: 50_000,
      },
    );
    expect(compacted).toBeTruthy();
    retries.applyCompaction(compacted!);

    expect(retries.turnLocalCompacted).toBe(true);
    expect(invalidateSentPrefixState).not.toHaveBeenCalled();
    expect(server.db.getLatestActiveCompaction(agent.id)).toBeNull();

    // Even when ephemeralTailHash is missing after compaction, turn-usage must NOT commit parent prefix state.
    const usage = createStepUsage(
      {
        db: server.db,
        router: { getPricingForModel: () => null } as never,
        tracer: { startSpan: () => ({}), endSpan: () => {} } as never,
        modelObserver: { isEnabled: () => false, record: () => {} } as never,
        lastObservedContext: new Map(),
        lastRequestFingerprints: new Map(),
        contextCacheTracker: { record: () => {} } as never,
        setSentPrefixState,
        setLastRequestFingerprint,
      },
      {
        convId: agent.id,
        userId,
        requestId: 'req-ovf',
        botId: agent.id,
        stepIndex: 0,
        stepStartMs: Date.now(),
        stepCompactionSeq: 0,
        offeredTools: [],
        prefixCacheKey: `${agent.id}:${agent.id}:chat`,
        ephemeralTailHash: undefined,
        skipPrefixCommit: retries.turnLocalCompacted,
        plan: {
          messages,
          rebuildReason: 'none',
          estimatedTokens: 100,
          nextSentState: { messages, sourceHashes: [], rebuiltTokens: 100, tools: [], model: 'test-model', providerId: 'prov-1' },
          selectMessagesForProvider: (m) => m,
        },
        agg: { input: 0, output: 0 },
      },
    );
    usage.commit(
      {
        providerId: 'prov-1',
        profileId: 'prof-1',
        model: 'test-model',
        effort: 'default',
        contextWindowTokens: 128_000,
        summaryThresholdTokens: 50_000,
      },
      {
        reply: { draft: { text: '' } },
        reasoning: '',
        toolCalls: [],
        stopReason: 'end_turn',
      } as never,
    );
    expect(setSentPrefixState).not.toHaveBeenCalled();
    expect(setLastRequestFingerprint).not.toHaveBeenCalled();
  });

  it('P1 #7: deferred-tool activations from ToolSearch stay turn-local for excluded automations and commit only when non-excluded', async () => {
    const { server, agent, userId } = makeServer();

    // Verify excluded automation discards staged ToolSearch activation.
    const activateSpy = vi.fn();
    const excludedOutcome = { allToolsReadOnly: true };
    const stagedExcluded = new Set<string>();
    registerPendingDeferredToolCommit(excludedOutcome, () => {
      if (stagedExcluded.size > 0) activateSpy(agent.id, [...stagedExcluded]);
    });
    const turn = new TurnGeneration(() => {});
    turn.start();
    const batch = createTurnToolBatch(
      {
        db: server.db,
        bus: server.bus,
        boxManager: {} as never,
        router: {} as never,
        autoReviewCache: new Map(),
        toolJournal: { record: () => {}, complete: () => {} } as never,
        turnSteer: { hasPending: () => false } as never,
        history: { activateDeferredTools: activateSpy } as never,
        pendingWorkLedger: { updateTurnProgress: () => {} } as never,
        results: {} as never,
        publishToolArtifacts: async () => {},
        collectVisionFrames: () => [],
        toolSpills: {} as never,
        workingState: { observeToolOutcome: () => {} } as never,
      } as never,
      {
        conversation: agent,
        speaker: agent,
        userId,
        requestId: 'req-ts-excluded',
        isGroup: false,
        turn,
        stepSignal: new AbortController().signal,
        turnState: new TurnStateHandle({ maxSteps: 5 }),
        steerHandle: null,
        turnTaskIntent: '',
        toolCallCount: 1,
        messages: [],
        toolCalls: [{ id: 'tc-search', name: 'ToolSearch', arguments: { query: 'box_write' } }],
        stepTools: {
          isReadOnly: () => true,
          checkAutoReview: () => ({ required: false, blocked: false }),
          executeApproved: async () => ({
            output: { ok: true, found: true, activated: ['box_write_file'], tools: [] },
            isError: false,
          }),
          read: async () => ({
            output: { ok: true, found: true, activated: ['box_write_file'], tools: [] },
            isError: false,
          }),
          setActiveModel: () => {},
          prefetch: () => {},
          discardAll: () => {},
        },
        timeoutSuspension: {} as never,
        delivery: new TurnDelivery({} as TurnLifecycle, agent.id, true),
        verificationTracker: new TurnVerificationTracker(),
        onActivateDeferredTools: (names) => {
          for (const n of names) stagedExcluded.add(n);
        },
      },
    );
    await batch.run();
    batch.dispose();
    expect(stagedExcluded.has('box_write_file')).toBe(true);
    expect(activateSpy).not.toHaveBeenCalled();

    settlePendingDeferredToolCommit(excludedOutcome, true);
    expect(activateSpy).not.toHaveBeenCalled();
    expect(server.kernel.history.getEffectiveActivatedTools(agent.id).has('box_write_file')).toBe(false);

    // Verify non-excluded turn commits the staged activation.
    const keptOutcome = { allToolsReadOnly: true };
    const stagedKept = new Set<string>(['box_write_file']);
    registerPendingDeferredToolCommit(keptOutcome, () => {
      if (stagedKept.size > 0) activateSpy(agent.id, [...stagedKept]);
    });
    settlePendingDeferredToolCommit(keptOutcome, false);
    expect(activateSpy).toHaveBeenCalledWith(agent.id, ['box_write_file']);
  });

  it('P1 #2 (turn-retry companion): suppresses trailing assistant prose after non-echo SendToUser', () => {
    const { server, agent } = makeServer();
    const delivery = new TurnDelivery({} as TurnLifecycle, agent.id, false);

    const finalize = vi.fn();
    const remove = vi.fn();
    const retries = createTurnRetries(
      {
        db: server.db,
        bus: server.bus,
        turnSteer: { hasPending: () => false } as never,
        history: { isCompanionOrConciseBot: () => false } as never,
        summaries: { streamSummaryText: async () => '' } as never,
        summarizer: new SummarizationOrchestrator(),
        backgroundJobs: { listJobs: () => [] } as never,
        listSubagents: () => [],
        isDemoLlmMode: () => true,
        invalidateSentPrefixState: () => {},
      },
      {
        conversation: agent,
        speaker: agent,
        signal: new AbortController().signal,
        messages: [],
        turnToolNamesUsed: [],
        addReminder: () => {},
        steerHandle: null,
        turnState: new TurnStateHandle({ maxSteps: 10 }),
        delivery,
        verificationTracker: new TurnVerificationTracker(),
        isSilenceAllowedTurn: false,
      },
    );

    // Non-echo SendToUser MUST suppress trailing prose to avoid double-sending.
    retries.settle(
      {
        reply: { draft: { text: 'Duplicate prose.', entryId: 'reply-2' }, finalize, remove },
        toolCalls: [{ id: 'stu-real', name: 'SendToUser', arguments: { content: 'Fresh message to user.' } }],
        loopDetected: false,
        stopReason: 'tool_use',
      } as never,
      new Set(['SendToUser']),
    );
    expect(remove).toHaveBeenCalledTimes(1);
    expect(finalize).not.toHaveBeenCalled();
  });
});
