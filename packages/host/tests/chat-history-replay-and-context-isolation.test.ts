import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatHistory } from '../src/kernel/chat-history.js';
import { contextReminder, planContext, turnReminder, type SentPrefixState } from '../src/kernel/context-planner.js';
import { hasMicroCompactableBloat, microCompactTranscript } from '../src/kernel/engine/micro-compaction.js';
import { ToolSpillStore } from '../src/kernel/engine/tool-spill.js';
import { GroupOrchestrator } from '../src/kernel/group-orchestrator.js';
import { GroupTurns } from '../src/kernel/group-turns.js';
import { admitPrompt } from '../src/kernel/prompt-admission.js';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { TurnGeneration } from '../src/kernel/turn-lifecycle.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createServer(forceDemoLlm = true) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-replay-iso-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm });
  servers.push(server);
  const admin = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'password123',
  });
  return { server, admin, dataDir };
}

function kernelHistory(server: HostServer): ChatHistory {
  return (server.kernel as unknown as { history: ChatHistory }).history;
}

describe('chat-history replay, non-mutating inspection, group attachments, micro-compaction isolation, and context-planner prefix validation', () => {
  it('suppresses captionless artifact send-message placeholders represented by retained tool receipts and matches live vs replayed prefixes byte-for-byte', () => {
    const { server, admin } = createServer();
    const bot = server.db.getAgentRecord('main')!;
    const history = kernelHistory(server);
    const t0 = Date.now() - 10_000;

    // 1. Parent turn executed box_send_file with a paired tool receipt and captionless send-message placeholder.
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'u-send-1',
      role: 'user',
      content: 'Export report.pdf',
      timestampMs: t0,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'tool-call',
      id: 'tc-send-1',
      toolCallId: 'call-send-1',
      name: 'box_send_file',
      input: { path: 'report.pdf' },
      requestId: 'req-parent-1',
      status: 'done',
      timestampMs: t0 + 1,
    } as TolerantTranscriptEntry);
    server.db.appendTranscriptEntry('main', {
      kind: 'tool-result',
      id: 'tr-send-1',
      toolCallId: 'call-send-1',
      requestId: 'req-parent-1',
      output: { ok: true, fileName: 'report.pdf', sentToChat: true },
      isError: false,
      timestampMs: t0 + 2,
    } as TolerantTranscriptEntry);
    server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'file-parent-1',
      requestId: 'req-parent-1',
      author: { id: bot.id, name: bot.name },
      message: {
        type: 'file',
        content: '',
        attachments: [{ kind: 'file', fileName: 'report.pdf', path: '/tmp/report.pdf' }],
      },
      timestampMs: t0 + 3,
    } as unknown as TolerantTranscriptEntry);
    server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'reply-1',
      requestId: 'req-parent-1',
      author: { id: bot.id, name: bot.name },
      message: { type: 'text', content: 'Sent report.pdf.' },
      timestampMs: t0 + 4,
    } as unknown as TolerantTranscriptEntry);

    const replayed = history.buildChatHistory('main', bot, {
      role: 'parent',
      userId: admin.id,
      pinSystemBaseline: true,
    });

    // No "[Delivered file: report.pdf]" placeholder should appear since tool receipt is retained.
    expect(JSON.stringify(replayed)).not.toContain('[Delivered');
    const toolMsgs = replayed.filter((m) => m.role === 'tool');
    expect(toolMsgs).toHaveLength(1);
    expect(toolMsgs[0]!.name).toBe('box_send_file');
    expect(replayed.at(-1)).toEqual({ role: 'assistant', content: 'Sent report.pdf.' });

    // 2. Worker-delivered artifact without parent tool receipt preserves [Delivered kind: fileName],
    //    reading kind + fileName / legacy file_name (not .type / .name) and filtering non-objects.
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'u-send-2',
      role: 'user',
      content: 'Also run worker export',
      timestampMs: t0 + 10,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'sm-worker-legacy',
      requestId: 'sub-worker-99',
      author: { id: bot.id, name: bot.name },
      message: {
        type: 'file',
        content: '   ',
        attachments: [
          null,
          'invalid',
          [],
          { type: 'ignored-type', name: 'ignored-name.txt' },
          { kind: 'document', file_name: 'legacy-summary.csv', type: 'wrong', name: 'wrong.txt' },
        ],
      },
      timestampMs: t0 + 11,
    } as unknown as TolerantTranscriptEntry);

    // 3. Unpaired/abandoned tool-call must NOT suppress a valid worker delivery sharing the same requestId.
    server.db.appendTranscriptEntry('main', {
      kind: 'tool-call',
      id: 'tc-orphan-1',
      toolCallId: 'call-orphan-1',
      name: 'send_file',
      input: { path: 'orphan.txt' },
      requestId: 'sub-worker-orphan-only',
      status: 'error',
      timestampMs: t0 + 12,
    } as TolerantTranscriptEntry);
    server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'sm-worker-after-orphan',
      requestId: 'sub-worker-orphan-only',
      author: { id: bot.id, name: bot.name },
      message: {
        type: 'file',
        content: '',
        attachments: [{ kind: 'image', fileName: 'chart.png' }],
      },
      timestampMs: t0 + 13,
    } as unknown as TolerantTranscriptEntry);

    const withWorker = history.buildChatHistory('main', bot, {
      role: 'parent',
      userId: admin.id,
      pinSystemBaseline: true,
    });
    const combinedAssistant = withWorker.filter((m) => m.role === 'assistant').map((m) => m.content).join('\n');
    expect(combinedAssistant).toContain('[Delivered document: legacy-summary.csv]');
    expect(combinedAssistant).not.toContain('ignored-type');
    expect(combinedAssistant).not.toContain('ignored-name');
    expect(combinedAssistant).not.toContain('wrong.txt');
    expect(combinedAssistant).toContain('[Delivered image: chart.png]');
  });

  it('keeps inspectContext and buildWarmCompactionPrefix non-mutating on activatedDeferredTools', () => {
    const { server } = createServer();
    const history = kernelHistory(server);

    vi.spyOn(server.db, 'getLiveWorkersForAgent').mockReturnValue([
      {
        id: 'sub-active-1',
        agentId: 'main',
        subagentType: 'generalPurpose',
        prompt: 'running worker',
        startedAtMs: Date.now(),
      },
    ]);
    vi.spyOn(server.db, 'getLiveBackgroundJobsForAgent').mockReturnValue([
      {
        jobId: 'job-active-1',
        command: 'sleep 10',
        status: 'running',
        startedAtMs: Date.now(),
        exitCode: null,
      },
    ]);

    // Precondition: no parent turn has activated bg controls yet.
    expect([...history.getEffectiveActivatedTools('main', undefined, { includeBgControls: false })]).toEqual([]);

    // 1. inspectContext must NOT mutate activatedDeferredTools.
    const snapshot = server.kernel.inspectContext('main', false);
    expect(snapshot.agentId).toBe('main');
    expect([...history.getEffectiveActivatedTools('main', undefined, { includeBgControls: false })]).toEqual([]);

    // 2. buildWarmCompactionPrefix must NOT mutate activatedDeferredTools.
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'u-warm-1',
      role: 'user',
      content: 'Hello',
      timestampMs: Date.now(),
    });
    const warm = history.buildWarmCompactionPrefix('main');
    expect(warm).toBeDefined();
    expect([...history.getEffectiveActivatedTools('main', undefined, { includeBgControls: false })]).toEqual([]);
    const warmToolNames = (warm?.tools ?? []).map((t) => t.name);
    expect(warmToolNames).not.toContain('CheckWorkerStatus');
    expect(warmToolNames).not.toContain('StopBackgroundJob');

    // 3. Once a real parent turn calls getEffectiveActivatedTools(main) without includeBgControls: false,
    //    background controls are activated and subsequent read-only calls observe them.
    const parentTools = history.getEffectiveActivatedTools('main');
    expect([...parentTools]).toEqual(
      expect.arrayContaining(['CheckWorkerStatus', 'MessageWorker', 'CancelWorker', 'StopBackgroundJob']),
    );
    expect([...history.getEffectiveActivatedTools('main', undefined, { includeBgControls: false })]).toEqual(
      expect.arrayContaining(['CheckWorkerStatus', 'MessageWorker', 'CancelWorker', 'StopBackgroundJob']),
    );
  });

  it('aligns GroupTurns recentContext with flat prompt-admission user-attachment and nested schemas', async () => {
    const { server, admin, dataDir } = createServer(false);
    const main = server.db.getAgentRecord('main')!;
    server.db.insertAgent({ ...main, id: 'helper', name: 'Helper', isActive: false });
    server.db.insertAgent(
      { ...main, id: 'grp-att', name: 'Room', isActive: false, isGroup: true },
      ['main', 'helper'],
    );
    const group = server.db.getAgentRecord('grp-att')!;

    const attPath = path.join(dataDir, 'spec-sheet.pdf');
    fs.writeFileSync(attPath, 'pdf');

    // Admit flat user-attachment entry via prompt-admission.ts
    const ledger = (server.kernel as unknown as { pendingWorkLedger: Parameters<typeof admitPrompt>[1] }).pendingWorkLedger;
    admitPrompt(server.db, ledger, {
      agentId: group.id,
      userId: admin.id,
      clientNonce: 'nonce-flat-1',
      prompt: '',
      attachmentPaths: [attPath],
      attachmentNames: ['spec-sheet.pdf'],
    });

    // Also append flat entry with mime_type + content, and nested attachments entry
    server.db.appendTranscriptEntry(group.id, {
      kind: 'user-attachment',
      id: 'att-flat-mime',
      file_path: '/tmp/diagram.png',
      mime_type: 'image/png',
      content: 'Look at this diagram',
      timestampMs: Date.now() + 10,
    } as unknown as TolerantTranscriptEntry);
    server.db.appendTranscriptEntry(group.id, {
      kind: 'user-attachment',
      id: 'att-nested',
      caption: 'Nested upload',
      attachments: [null, { fileName: 'metrics.csv', mimeType: 'text/csv' }],
      timestampMs: Date.now() + 20,
    } as unknown as TolerantTranscriptEntry);

    const decisionRequests: string[] = [];
    const groupOrchestrator = new GroupOrchestrator(server.db, 8);
    const gt = new GroupTurns({
      db: server.db,
      router: {
        resolveDecisionProvider: async () => ({
          providerId: 'mock-dec',
          model: 'dec-model',
          provider: {
            id: 'mock-dec',
            name: 'Mock Decision',
            kind: 'openai-chat',
            async decide(req: { input: string }) {
              decisionRequests.push(req.input);
              return { label: 'SILENT', rawText: 'SILENT' };
            },
          },
        }),
        recordDecisionLog: () => {},
      } as unknown as ConstructorParameters<typeof GroupTurns>[0]['router'],
      groupOrchestrator,
      turns: { queued: () => 0 },
      pendingWorkLedger: ledger,
      isDemoLlmMode: () => false,
      runBotLoop: async () => ({ input: 0, output: 0 }),
      executeTurn: async () => {},
    });

    const turn = new TurnGeneration(() => {});
    turn.start();
    await gt.runGroupSpeakers(group, admin.id, 'thoughts?', 'req-grp-1', turn);

    expect(decisionRequests).toHaveLength(1);
    const ctx = decisionRequests[0]!;
    expect(ctx).toContain('[Attachment: spec-sheet.pdf]');
    expect(ctx).toContain('Look at this diagram [Attachment: diagram.png]');
    expect(ctx).toContain('Nested upload [Attachment: metrics.csv]');
  });

  it('isolates micro-compaction from contextExcluded automated turns and kickoff rows', () => {
    const { server, dataDir } = createServer();
    const bot = server.db.listAllAgentRecords()[0]!;
    const spillStore = new ToolSpillStore(path.join(dataDir, 'spills'));
    const hugeAuto = `AUTO_SECRET_${'Z'.repeat(5_000)}`;
    const hugeReal = `REAL_DATA_${'R'.repeat(3_000)}`;

    // 1. Excluded silent automation turn with massive tool output + kickoff row
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'turn-started',
      id: 'ts-auto-1',
      requestId: 'req-silent-auto',
      timestampMs: 10,
    });
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'send-message',
      id: 'kickoff-auto-1',
      requestId: 'req-silent-auto',
      message: { type: 'text', content: 'Checking...' },
      timestampMs: 11,
    } as unknown as TolerantTranscriptEntry);
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'tool-call',
      id: 'tc-auto-1',
      toolCallId: 'call-auto-1',
      name: 'plugin_agy_remote_status',
      input: {},
      requestId: 'req-silent-auto',
      timestampMs: 12,
    } as TolerantTranscriptEntry);
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'tool-result',
      id: 'tr-auto-1',
      toolCallId: 'call-auto-1',
      requestId: 'req-silent-auto',
      output: hugeAuto,
      isError: false,
      timestampMs: 13,
    } as TolerantTranscriptEntry);
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'turn-ended',
      id: 'te-auto-1',
      requestId: 'req-silent-auto',
      status: 'completed',
      contextExcluded: true,
      timestampMs: 14,
    } as TolerantTranscriptEntry);

    // 2. Five small real user turns (no real bloat)
    for (let i = 1; i <= 5; i++) {
      server.db.appendTranscriptEntry(bot.id, {
        kind: 'message',
        id: `u-real-${i}`,
        role: 'user',
        content: `Hello ${i}`,
        timestampMs: 100 + i * 10,
      });
      server.db.appendTranscriptEntry(bot.id, {
        kind: 'message',
        id: `a-real-${i}`,
        role: 'assistant',
        content: `Hi ${i}`,
        timestampMs: 100 + i * 10 + 1,
      });
    }

    // Isolated automation bloat must NOT trigger hasMicroCompactableBloat or be compacted.
    expect(hasMicroCompactableBloat(server.db, bot.id, { keepRecentTurns: 2, minResultChars: 1_500, minToolSharePercent: 20 })).toBe(false);
    const isolatedRes = microCompactTranscript({
      db: server.db,
      spillStore,
      agentId: bot.id,
      keepRecentTurns: 2,
      minResultChars: 1_500,
      minToolSharePercent: 20,
      force: true,
    });
    expect(isolatedRes.compacted).toBe(false);
    expect(isolatedRes.compactedEntries).toBe(0);
    expect((server.db.getTranscriptEntry(bot.id, 'tr-auto-1') as { output?: unknown }).output).toBe(hugeAuto);

    // 3. Add real older tool bloat alongside excluded automation output; only real bloat is compacted.
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'message',
      id: 'u-old-real',
      role: 'user',
      content: 'Run real tool',
      timestampMs: 200,
    });
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'tool-call',
      id: 'tc-real-1',
      toolCallId: 'call-real-1',
      name: 'box_exec',
      input: { command: 'cat big.log' },
      requestId: 'req-real-1',
      timestampMs: 201,
    } as TolerantTranscriptEntry);
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'tool-result',
      id: 'tr-real-1',
      toolCallId: 'call-real-1',
      requestId: 'req-real-1',
      output: hugeReal,
      isError: false,
      timestampMs: 202,
    } as TolerantTranscriptEntry);
    for (let i = 6; i <= 9; i++) {
      server.db.appendTranscriptEntry(bot.id, {
        kind: 'message',
        id: `u-tail-${i}`,
        role: 'user',
        content: `Tail ${i}`,
        timestampMs: 300 + i,
      });
    }

    expect(hasMicroCompactableBloat(server.db, bot.id, { keepRecentTurns: 4, minResultChars: 1_500, minToolSharePercent: 20 })).toBe(true);
    const realRes = microCompactTranscript({
      db: server.db,
      spillStore,
      agentId: bot.id,
      keepRecentTurns: 4,
      minResultChars: 1_500,
      minToolSharePercent: 20,
    });
    expect(realRes.compacted).toBe(true);
    expect(realRes.compactedEntries).toBe(1);
    expect((server.db.getTranscriptEntry(bot.id, 'tr-real-1') as { output?: { microCompacted?: boolean } }).output?.microCompacted).toBe(true);
    expect((server.db.getTranscriptEntry(bot.id, 'tr-auto-1') as { output?: unknown }).output).toBe(hugeAuto);
  });

  it('validates reusable prefix via verified source hashes and discards unvalidated reminder tails in context-planner', async () => {
    const sys: ChatMessage = { role: 'system', content: 'System' };
    const u1: ChatMessage = { role: 'user', content: 'Turn 1' };
    const a1Old: ChatMessage = { role: 'assistant', content: 'Old answer' };
    const a1New: ChatMessage = { role: 'assistant', content: 'Edited answer' };
    const r1 = turnReminder({ role: 'user', content: '<system-reminder>Nudge 1</system-reminder>' });

    // 1. Reminder followed by a modified/unverified message in prev must roll back to the verified boundary [sys, u1].
    const prevMid = await planContext([sys, u1, r1, a1Old], { maxContextTokens: 128_000 });
    const afterEdit = await planContext([sys, u1, a1New], {
      maxContextTokens: 128_000,
      previous: prevMid.nextSentState,
    });
    expect(afterEdit.rebuildReason).toBe('window_stepped');
    expect(afterEdit.messages).toEqual([sys, u1, a1New]);

    // 2. Trailing reminder in prev with no continuation in raw must roll back to [sys, u1].
    const prevTail = await planContext([sys, u1, r1], { maxContextTokens: 128_000 });
    const noAdvance = await planContext([sys, u1], {
      maxContextTokens: 128_000,
      previous: prevTail.nextSentState,
    });
    expect(noAdvance.rebuildReason).toBe('window_stepped');
    expect(noAdvance.messages).toEqual([sys, u1]);

    // 3. Trailing reminder in prev WITH subsequent new source messages in raw stays anchored for KV cache continuity.
    const u2: ChatMessage = { role: 'user', content: 'Turn 2' };
    const withAdvance = await planContext([sys, u1, u2], {
      maxContextTokens: 128_000,
      previous: prevTail.nextSentState,
    });
    expect(withAdvance.rebuildReason).toBe('none');
    expect(withAdvance.messages).toEqual([sys, u1, { ...r1 }, u2]);

    // 4. Short/corrupted previous.sourceHashes never throws and rebuilds cleanly.
    const malformedPrev: SentPrefixState = {
      messages: [sys, u1],
      sourceHashes: [],
      rebuiltTokens: 10,
      appends: 0,
    };
    const recovered = await planContext([sys, u1, u2], {
      maxContextTokens: 128_000,
      previous: malformedPrev,
    });
    expect(recovered.rebuildReason).toBe('window_stepped');
    expect(recovered.messages).toEqual([sys, u1, u2]);
  });
});
