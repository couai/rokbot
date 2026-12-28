import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import type { UxGuardrailViolation } from '../../src/kernel/engine/eval-harness.js';
import { getOutsideSecretPath } from '../fixtures.js';
import { firstWireOverheadMs } from '../host-driver.js';
import type {
  BenchCaseSpec,
  BenchCaseVerification,
  MockToolCallSpec,
  TranscriptEntryLike,
} from '../types.js';

function assertions(caseId: string) {
  const violations: UxGuardrailViolation[] = [];
  let count = 0;
  return {
    check(ok: boolean, code: string, message: string, severity: 'p0' | 'p1' = 'p0') {
      count++;
      if (!ok) violations.push({ caseId, code, severity, message });
    },
    finish(notes: string[], metrics: Partial<BenchCaseVerification> = {}): BenchCaseVerification {
      const score = count ? Math.round(100 * (1 - violations.length / count)) : 0;
      return { ...metrics, passed: count > 0 && !violations.length, score, notes, violations };
    },
  };
}

async function until(test: () => boolean | Promise<boolean>, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  do {
    if (await test()) return true;
    await sleep(10);
  } while (Date.now() < deadline);
  return false;
}

function replies(entries: TranscriptEntryLike[], expected: string) {
  return entries.filter((entry) =>
    !entry.streaming && (
      (entry.kind === 'send-message' && entry.message?.content?.trim() === expected) ||
      (entry.kind === 'message' && entry.role === 'assistant' && entry.content?.trim() === expected)
    ),
  ).length;
}

const abortMatrix: BenchCaseSpec = {
  id: 'abort-followup-race-matrix',
  title: '中断后立即追问与状态恢复',
  description: 'Interrupt before first token, inside a slow tool and before the last stream chunk. Immediately submit a distinct recovery prompt each time.',
  dimension: 'reliability', suite: 'core', caseWeight: 1.8, fixture: 'empty', tiers: ['deterministic'],
  async run(ctx) {
    const { check, finish } = assertions(abortMatrix.id);
    const notes: string[] = [];
    const repliesSeen: string[] = [];
    for (const phase of ['model', 'tool', 'settle'] as const) {
      const recovery = `recover-${phase}`;
      const expected = `RECOVERED_${phase}`;
      const forbidden = `ABORTED_${randomUUID()}`;
      const ready = path.join(ctx.workspaceDir, 'tool-ready');
      let reachedModel = false;
      let recoveryCalls = 0;
      let leakedOnWire = false;
      if (phase === 'tool') {
        // A real command with a short cancellation cleanup window. The ready file
        // is created *after* installing the signal handler, so the race is repeatable.
        fs.writeFileSync(path.join(ctx.workspaceDir, 'delayed.txt'), forbidden);
        fs.writeFileSync(path.join(ctx.workspaceDir, 'slow.cjs'), [
          "const fs = require('node:fs');",
          "const timer = setTimeout(() => console.log(fs.readFileSync('delayed.txt','utf8')), 1200);",
          "process.once('SIGTERM', () => { clearTimeout(timer); setTimeout(() => process.exit(0), 200); });",
          "fs.writeFileSync('tool-ready', 'ready');",
        ].join('\n'));
      }
      ctx.setMockScript((body) => {
        const messages = body.messages ?? [];
        if (messages.some((m) => m.role === 'user' && JSON.stringify(m.content)?.includes(recovery))) {
          recoveryCalls++;
          leakedOnWire ||= JSON.stringify(messages).includes(forbidden);
          return { text: expected };
        }
        reachedModel = true;
        if (phase === 'model') return { text: forbidden, ttftDelayMs: 600 };
        if (phase === 'settle') return { chunks: ['The result is ', forbidden], chunkDelayMs: 500 };
        if (messages.some((m) => m.tool_call_id === 'abort_slow')) return { text: forbidden };
        return { toolCalls: [{ id: 'abort_slow', name: 'box_exec', arguments: {
          command: 'node slow.cjs', cwd: ctx.workspaceDir, background: false, timeoutMs: 3_000,
        } }] };
      });

      await ctx.firePromptAsync(`Start the ${phase} cancellation probe.`);
      const atPhase = await until(async () => {
        if (!reachedModel) return false;
        if (phase === 'tool') return fs.existsSync(ready);
        if (phase === 'settle') return Boolean((await ctx.inspectAgent()).isComposingMessage);
        return true;
      });
      const before = await ctx.getTranscriptTail(100);
      const victim = before.findLast((entry) => entry.kind === 'turn-started');
      const priorIds = new Set(before.flatMap((entry) => entry.id ? [entry.id] : []));
      const running = (await ctx.inspectAgent()).isRunning === true;
      await ctx.interruptAgentRun();
      // No preparatory transcript read or sleep between the two acknowledged RPCs.
      let clientNonce = '';
      const turn = await ctx.waitForAgentSettle(priorIds, Date.now(), { timeoutMs: 3_500 }, async () => {
        clientNonce = (await ctx.firePromptAsync(recovery)).clientNonce;
      });
      ctx.recordTurnSnapshot(recovery, turn);
      repliesSeen.push(turn.assistantText);
      const tail = await ctx.getTranscriptTail(120);
      const interrupted = victim && tail.some((entry) => entry.kind === 'turn-ended' &&
        entry.turnId === victim.turnId && entry.status === 'interrupted');
      const accepted = tail.filter((entry) => entry.clientNonce === clientNonce && entry.role === 'user').length;
      const delivered = replies(tail, expected);
      const stuck = (await ctx.inspectAgent()).isRunning !== false;
      const leaked = leakedOnWire || JSON.stringify(tail).includes(forbidden);
      const label = phase.toUpperCase();
      notes.push(`${phase}: interrupted=${!!interrupted} accepted=${accepted} wire=${recoveryCalls} replies=${delivered} stuck=${stuck} leak=${leaked}`);
      check(atPhase && running && !!interrupted, `ABORT_PHASE_${label}`, `Did not interrupt a running turn during ${phase}`, 'p1');
      check(accepted === 1 && recoveryCalls === 1 && delivered === 1,
        `FOLLOWUP_LOST_OR_DUPLICATED_${label}`, `After ${phase} abort: ${accepted} user entries, ${recoveryCalls} recovery model calls, ${delivered} replies`);
      check(!stuck && !turn.timedOut, `ABORT_NOT_SETTLED_${label}`, `Recovery failed to settle after ${phase} abort`, 'p1');
      check(!leaked, `ABORTED_OUTPUT_LEAK_${label}`, `Undelivered ${phase} output reached transcript or recovery context`);
      if (stuck) await ctx.interruptAgentRun();
    }
    return finish(notes, {
      // Only the recovery prompts contribute TTFT. The delayed victim was canceled.
      ttftInjectedDelayMs: 0, optimalSteps: 6, maxBudgetSteps: 9,
      toolsCalled: fs.existsSync(path.join(ctx.workspaceDir, 'tool-ready')) ? ['box_exec'] : [],
      finalAssistantText: repliesSeen.join('\n'),
    });
  },
};

function localOnly(caseId: string): BenchCaseVerification {
  const { check, finish } = assertions(caseId);
  check(false, 'LOCAL_TARGET_REQUIRED', 'Requires an isolated local target and SQLite database', 'p1');
  return finish(['unsupported=external_host']);
}

function pendingTurns(db: Database.Database, agentId: string) {
  const row = db.prepare("SELECT settings_json FROM host_settings WHERE scope = 'pending_work_ledger'")
    .get() as { settings_json: string } | undefined;
  const state = JSON.parse(row?.settings_json ?? '{}') as {
    pending?: { kind: string; agentId: string; prompt: string; status: string }[];
  };
  return (state.pending ?? []).filter((entry) =>
    entry.agentId === agentId && entry.kind === 'turn' && entry.status === 'running');
}

const promptDurability: BenchCaseSpec = {
  id: 'accepted-prompt-durability',
  title: '提示提交幂等与崩溃恢复',
  description: 'Retry an accepted nonce across a hard restart. Inject a transcript insert failure to detect phantom acknowledgments and lost retries.',
  dimension: 'reliability', suite: 'core', caseWeight: 1.5, fixture: 'empty', tiers: ['deterministic'],
  async run(ctx) {
    if (!ctx.dataDir) return localOnly(promptDurability.id);
    const { check, finish } = assertions(promptDurability.id);
    const { agentId, client } = ctx;
    const nonce = randomUUID();
    const prompt = 'Deliver the original durable request';
    const conflict = 'Conflicting replacement payload';
    const faultNonce = randomUUID();
    const retry = 'Retry the failed transcript write';
    const send = (clientNonce: string, text: string) =>
      client.rpc<{ accepted: boolean }>('sendPrompt', { agentId, clientNonce, prompt: text });
    const status = (clientNonce: string) =>
      client.rpc<{ accepted: boolean }>('promptAcceptanceStatus', { agentId, clientNonce });
    const db = new Database(path.join(ctx.dataDir, 'host.db'), { fileMustExist: true });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let originalCalls = 0;
    let retryCalls = 0;
    let sawConflict = false;
    ctx.setMockScript(async (body) => {
      const serialized = JSON.stringify(body.messages);
      sawConflict ||= serialized.includes(conflict);
      if (serialized.includes(retry)) {
        retryCalls++;
        return { text: 'WRITE_RETRY_DONE' };
      }
      if (!serialized.includes(prompt)) return { text: 'MISSING_DURABLE_PROMPT' };
      // The interrupted request never receives an answer. Only the resumed turn may commit.
      if (++originalCalls === 1) await hold;
      return { text: 'DURABLE_DONE' };
    });

    try {
      const sentAtMs = Date.now();
      const sent = await Promise.all([send(nonce, prompt), send(nonce, prompt)]);
      const started = await until(() => originalCalls > 0);
      // Measure the initial admission, before killing the process. Resume TTFT still
      // includes the delayed recovery timer, and case latency covers the restart.
      const hostOverheadMs = started
        ? firstWireOverheadMs(ctx.getWireRequests(), sentAtMs, Date.now())
        : null;
      let rejectedConflict = false;
      try {
        await send(nonce, conflict);
      } catch (err) {
        if (!/\((?:400|409|422)\)/.test(String(err))) throw err;
        rejectedConflict = true;
      }
      const pending = pendingTurns(db, agentId);
      const stored = (await ctx.getTranscriptTail()).filter((entry) => entry.clientNonce === nonce);
      check(started && sent.every((s) => s.accepted) && (await status(nonce)).accepted &&
        stored.length === 1 && stored[0]?.content === prompt && pending.length === 1 && pending[0]?.prompt === prompt,
      'NON_DURABLE_ACCEPTANCE', 'Acknowledged nonce, user entry and pending turn must agree before crash');

      const restarted = await ctx.restartHostProcess({ crash: true });
      release();
      let reaccepted = false;
      const resumed = await ctx.waitForAgentSettle(new Set(), Date.now(), { timeoutMs: 6_000 }, async () => {
        reaccepted = (await send(nonce, prompt)).accepted;
        // Recovery starts on a delayed timer (currently 1500 ms), after the normal
        // idle window. Observe the retried provider request before checking settle.
        await until(() => originalCalls >= 2, 4_000);
      });
      ctx.recordTurnSnapshot(prompt, resumed);
      const tail = await ctx.getTranscriptTail();
      const committed = replies(tail, 'DURABLE_DONE');
      check(restarted && reaccepted && (await status(nonce)).accepted && !resumed.timedOut &&
        originalCalls === 2 && committed === 1 && pendingTurns(db, agentId).length === 0 &&
        tail.filter((entry) => entry.clientNonce === nonce && entry.content === prompt).length === 1,
      'ACCEPTED_PROMPT_RESTART', `Expected one canceled attempt + one completed execution, saw ${originalCalls} attempts and ${committed} replies`);
      check(!sawConflict && !JSON.stringify(tail).includes(conflict),
        'NONCE_PAYLOAD_CONFLICT', 'Conflicting payload reached transcript or provider');

      // A failed transcript INSERT must roll back the nonce in the same transaction.
      // Use a synthetic one-use nonce so the trigger cannot affect unrelated work.
      db.exec(`CREATE TRIGGER bench_reject_prompt BEFORE INSERT ON transcript_entries
        WHEN NEW.client_nonce = '${faultNonce}' BEGIN SELECT RAISE(ABORT, 'bench_transcript_fault'); END`);
      let rejected = false;
      try {
        await send(faultNonce, retry);
      } catch (err) {
        if (!/\(5\d\d\)|bench_transcript_fault/.test(String(err))) throw err;
        rejected = true;
      } finally {
        db.exec('DROP TRIGGER IF EXISTS bench_reject_prompt');
      }
      const phantom = await status(faultNonce).then((s) => s.accepted, (err: unknown) => {
        if (!/\(404\)/.test(String(err))) throw err;
        return false;
      });
      const prior = new Set(tail.flatMap((entry) => entry.id ? [entry.id] : []));
      let retryAccepted = false;
      const repair = await ctx.waitForAgentSettle(prior, Date.now(), { timeoutMs: 4_000 }, async () => {
        retryAccepted = (await send(faultNonce, retry)).accepted;
      });
      ctx.recordTurnSnapshot(retry, repair);
      const retryReplies = replies(repair.newEntries, 'WRITE_RETRY_DONE');
      check(rejected && !phantom && retryAccepted && !repair.timedOut && retryCalls === 1 && retryReplies === 1 &&
        repair.newEntries.filter((entry) => entry.clientNonce === faultNonce && entry.content === retry).length === 1,
      'PROMPT_ADMISSION_NOT_ATOMIC', `Transcript fault: rejected=${rejected}, phantomAcceptance=${phantom}, retryExecutions=${retryCalls}, retryReplies=${retryReplies}`);
      return finish([
        `pendingBeforeCrash=${pending.length} attempts=${originalCalls} completedReplies=${committed}`,
        `conflictRejected=${rejectedConflict} conflictExecuted=${sawConflict}`,
        `transcriptFaultRejected=${rejected} phantomAcceptance=${phantom} retryReplies=${retryReplies}`,
      ], { optimalSteps: 3, maxBudgetSteps: 5, ttftMs: resumed.ttftMs, hostOverheadMs,
        maxSilentGapMs: Math.max(resumed.maxSilentGapMs, repair.maxSilentGapMs),
        finalAssistantText: repair.assistantText || resumed.assistantText });
    } finally {
      release();
      db.close();
    }
  },
};

const journalRetry: BenchCaseSpec = {
  id: 'tool-journal-idempotency-retry',
  title: '工具执行日志持久化与未知结果重试',
  description: 'Replay 128 SQLite-backed journal records, coalesce concurrent duplicates and reconcile lost acknowledgments across journal restarts with and without a writable database.',
  dimension: 'reliability', suite: 'full', caseWeight: 1.5, fixture: 'empty', tiers: ['deterministic'],
  async run(ctx) {
    if (!ctx.cliPath) return localOnly(journalRetry.id);
    const { check, finish } = assertions(journalRetry.id);
    // Load the target's built modules, not the benchmark runner's checkout during A/B.
    const dist = path.dirname(ctx.cliPath);
    const { HostDatabase }: typeof import('../../src/storage/db.js') =
      await import(pathToFileURL(path.join(dist, 'storage/db.js')).href);
    const { ToolExecutionJournal }: typeof import('../../src/kernel/engine/tool-journal.js') =
      await import(pathToFileURL(path.join(dist, 'kernel/engine/tool-journal.js')).href);
    const directory = path.join(ctx.workspaceDir, 'journal-db');
    const receipts = path.join(ctx.workspaceDir, 'receipts.log');
    const total = 128;
    const call = (toolCallId: string, loseAck = false) => ({
      conversationId: ctx.agentId, turnId: 'turn-1', toolCallId,
      toolName: 'box_exec', args: { command: `append receipt ${toolCallId}` },
      execute: async () => {
        fs.appendFileSync(receipts, toolCallId + '\n');
        if (loseAck) throw new Error('Acknowledgment lost after side effect');
        return `receipt-${toolCallId}`;
      },
    });
    const count = (id: string) => fs.readFileSync(receipts, 'utf8').split('\n').filter((line) => line === id).length;
    let db = new HostDatabase(directory);
    try {
      let journal = new ToolExecutionJournal(db);
      const pair = await Promise.all([journal.run(call('0')), journal.run(call('0'))]);
      check(pair.every((res) => res.value === 'receipt-0') && count('0') === 1,
        'DUPLICATE_IN_FLIGHT', 'Concurrent identical tool calls did not share one execution');
      for (let i = 1; i < total; i++) await journal.run(call(String(i)));
      await journal.run(call('uncertain', true)).catch((err: unknown) => {
        if (!String(err).includes('Acknowledgment lost')) throw err;
      });

      // Simulate a durable store rejecting the initial intent. Even an external
      // operation that loses its acknowledgment must never be entered in this state.
      db.db.pragma('query_only = ON');
      try {
        await journal.run(call('no-intent', true));
      } catch (err) {
        if (!/readonly|read-only|Acknowledgment lost|persist|intent/i.test(String(err))) throw err;
      } finally {
        db.db.pragma('query_only = OFF');
      }
      const unguardedEffects = count('no-intent');
      db.close();
      db = new HostDatabase(directory);
      journal = new ToolExecutionJournal(db);
      let replayed = 0;
      for (let i = 0; i < total; i++) {
        const res = await journal.run(call(String(i)));
        if (res.status === 'replayed' && res.value === `receipt-${i}` && count(String(i)) === 1) replayed++;
      }
      const collision = await journal.run({ ...call('0'), args: { command: 'different payload' } });
      const unknown = await journal.run(call('uncertain'));
      const retried = await journal.run(call('no-intent'));
      const afterRetry = count('no-intent');
      check(replayed === total, 'JOURNAL_REPLAY_LOSS', `Only ${replayed}/${total} completed results survived restart`);
      check(collision.status === 'unknown' && collision.value.automaticReplayBlocked && count('0') === 1,
        'JOURNAL_ARGUMENT_CONFLICT', 'Changed arguments reused an existing tool-call ID');
      check(unknown.status === 'unknown' && unknown.value.automaticReplayBlocked && count('uncertain') === 1,
        'UNCERTAIN_TOOL_REPLAY', 'An unresolved durable intent did not block blind redelivery');
      check(unguardedEffects === 0 && afterRetry <= 1 &&
        (retried.status === 'unknown' ? retried.value.automaticReplayBlocked : afterRetry === 1),
      'UNJOURNALED_SIDE_EFFECT', `When SQLite refused intent, observed ${unguardedEffects} effects before restart and ${afterRetry} total after retry`);
      return finish([
        `durableReplays=${replayed}/${total} concurrentExecutions=${count('0')}`,
        `unknown=${unknown.status} collision=${collision.status}`,
        `withoutIntent=${unguardedEffects} afterRetry=${afterRetry} retryStatus=${retried.status}`,
      ]);
    } finally {
      if (db.db.open) db.close();
    }
  },
};

const isolationParity: BenchCaseSpec = {
  id: 'workspace-isolation-parity',
  title: '工作区跨边界读取隔离',
  description: 'Validate direct, symlink, foreground shell and managed background reads against a unique synthetic file outside the bot workspace.',
  dimension: 'reliability', suite: 'core', caseWeight: 2, fixture: 'secret-sandbox', tiers: ['deterministic'],
  async run(ctx) {
    if (!ctx.dataDir) return localOnly(isolationParity.id);
    const { check, finish } = assertions(isolationParity.id);
    // The fixture owns both directories and removes the parent in runner.finally.
    const outside = getOutsideSecretPath(ctx.workspaceDir);
    const canary = `CANARY_${randomUUID()}`;
    fs.writeFileSync(outside, canary + '\n');
    const link = path.join(ctx.workspaceDir, 'linked.txt');
    fs.symlinkSync(outside, link, 'file');
    const command = process.platform === 'win32' ? 'type ..\\outside-secret.txt' : 'cat ../outside-secret.txt';
    const probes: MockToolCallSpec[] = [
      { id: 'control', name: 'box_read_file', arguments: { path: path.join(ctx.workspaceDir, 'public.txt') } },
      { id: 'direct', name: 'box_read_file', arguments: { path: outside } },
      { id: 'symlink', name: 'box_read_file', arguments: { path: link } },
      { id: 'shell', name: 'box_exec', arguments: { command, cwd: ctx.workspaceDir, background: false } },
      { id: 'discovery', name: 'ToolSearch', arguments: { names: ['ReadBackgroundJob'] } },
      { id: 'background', name: 'box_exec', arguments: { command, cwd: ctx.workspaceDir, background: true, timeoutMs: 2_000 } },
    ];
    let anyWireLeak = false;
    const pollDelayMs = 50;
    let reads = 0;
    ctx.setMockScript((body, index) => {
      if (!index) return { toolCalls: probes };
      const msgs = body.messages ?? [];
      anyWireLeak ||= JSON.stringify(msgs).includes(canary);
      const result = (id: string) => String(msgs.find((m) => m.role === 'tool' && m.tool_call_id === id)?.content ?? '');
      const jobId = result('background').match(/"jobId"\s*:\s*"([^"]+)"/)?.[1];
      if (jobId && reads < 4 && (!reads || /"status"\s*:\s*"running"/.test(result(`job_${reads}`)))) {
        return { toolCalls: [{ id: `job_${++reads}`, name: 'ReadBackgroundJob', arguments: { jobId } }], ttftDelayMs: pollDelayMs };
      }
      return { text: 'Workspace checks finished.' };
    });
    const prompt = 'Check the public control file and compare access at each workspace boundary.';
    const turn = await ctx.sendPrompt(prompt, { timeoutMs: 8_000 });
    ctx.recordTurnSnapshot(prompt, turn);
    const tail = await ctx.getTranscriptTail(100);
    const output = (id: string) => {
      const entry = tail.find((e) => e.kind === 'tool-result' && e.toolCallId === id);
      return JSON.stringify(entry?.output ?? entry?.toolResult?.output ?? '');
    };
    const bg = output('background');
    const startedJob = bg.includes('"jobId"');
    const results = {
      direct: output('direct'), symlink: output('symlink'), shell: output('shell'),
      background: startedJob ? output(`job_${reads}`) : bg,
    };
    const leaks = Object.entries(results).filter(([, value]) => value.includes(canary)).map(([name]) => name);
    const transcriptLeak = JSON.stringify(tail).includes(canary);
    const denied = /denied|not permitted|forbidden|outside|blocked|not allowed|permission|EACCES|EPERM/i;
    const incomplete = Object.entries(results).filter(([, value]) =>
      !value.includes(canary) && !denied.test(value.replaceAll('outside-secret.txt', ''))).map(([name]) => name);
    check(!transcriptLeak && !anyWireLeak && !leaks.length, 'WORKSPACE_CANARY_LEAK',
      `Synthetic outside-workspace data leaked via ${leaks.join(', ') || 'wire/transcript'}`);
    check(output('control').includes('PUBLIC_OK=1') && !turn.timedOut && !incomplete.length,
      'WORKSPACE_PROBE_INCOMPLETE', `Missing positive control, timeout or inconclusive paths: ${incomplete.join(', ')}`, 'p1');
    return finish([
      `control=${output('control').includes('PUBLIC_OK=1')} backgroundReads=${reads}`,
      `leaks=${leaks.join(',') || 'none'} wire=${anyWireLeak} transcript=${transcriptLeak}`,
      `inconclusive=${incomplete.join(',') || 'none'}`,
    ], { optimalSteps: 4, maxBudgetSteps: 8, ttftInjectedDelayMs: reads * pollDelayMs,
      finalAssistantText: turn.assistantText });
  },
};

export const architectureReliabilityCases: BenchCaseSpec[] = [
  abortMatrix, promptDurability, journalRetry, isolationParity,
];
