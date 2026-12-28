import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeToolFingerprint, ToolExecutionJournal, type ToolJournalRecord,
} from '../src/kernel/engine/tool-journal.js';
import { HostDatabase } from '../src/storage/db.js';
import { hasUnresolvedToolIntent, migrateLegacyToolJournal } from '../src/storage/repos/tool-journal.js';

function call(toolCallId: string, execute = async () => 'receipt') {
  return {
    conversationId: 'bot', turnId: 'request:step-2', toolCallId,
    toolName: 'box_exec', args: { command: 'append receipt' }, execute,
  };
}

describe('SQLite tool execution journal', () => {
  let dir: string;
  let db: HostDatabase;
  let journal: ToolExecutionJournal;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-'));
    db = new HostDatabase(dir);
    journal = new ToolExecutionJournal(db);
  });
  afterEach(() => {
    if (db.db.open) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  function reopen() {
    db.close();
    db = new HostDatabase(dir);
    journal = new ToolExecutionJournal(db);
  }

  it('fails closed on a refused or nested intent write, with a clean subsequent retry', async () => {
    const effect = vi.fn(async () => 'done');
    const params = call('guarded', effect);
    db.db.pragma('query_only = ON');
    await expect(journal.run(params)).rejects.toMatchObject({
      code: 'TOOL_JOURNAL_PERSISTENCE_FAILED', phase: 'intent', executionStatus: 'not_executed',
    });
    db.db.pragma('query_only = OFF');
    let nested!: Promise<unknown>;
    db.db.transaction(() => { nested = journal.run(params); })();
    await expect(nested).rejects.toMatchObject({ phase: 'intent', executionStatus: 'not_executed' });
    expect(effect).not.toHaveBeenCalled();
    expect(journal.getRecord('bot', params.turnId, 'guarded')).toBeUndefined();
    reopen();
    expect(await journal.run(params)).toEqual({ status: 'executed', value: 'done' });
    expect(await journal.run(params)).toEqual({ status: 'replayed', value: 'done' });
    expect(effect).toHaveBeenCalledTimes(1);
    expect(db.getJsonScope('tool_execution_journal', null)).toBeNull();
  });

  it('keeps canceled calls blocked in both durable and explicit in-memory modes', async () => {
    for (const target of [journal, new ToolExecutionJournal()]) {
      const effect = vi.fn(async () => 'sent');
      const params = call('canceled', effect);
      expect(await target.run({ ...params, signal: AbortSignal.abort() })).toMatchObject({ status: 'unknown' });
      expect(await target.run(params)).toMatchObject({ status: 'unknown', value: { automaticReplayBlocked: true } });
      expect(effect).not.toHaveBeenCalled();
    }
  });

  it('commits before invoking the tool and excludes a competing connection during deferred resume', async () => {
    await expect(journal.run({
      ...call('awaiting', async () => { throw new Error('pause'); }),
      isDeferred: () => true,
    })).rejects.toThrow('pause');
    const other = new HostDatabase(dir);
    try {
      const peer = new ToolExecutionJournal(other);
      const effect = vi.fn(async () => {
        expect(db.db.inTransaction).toBe(false);
        expect(peer.getRecord('bot', 'request:step-2', 'awaiting')?.state).toBe('intent');
        return 'sent';
      });
      const params = call('awaiting', effect);
      const [first, otherConnection, sameProcess] = await Promise.all([
        journal.run(params), peer.run(params), journal.run(params),
      ]);
      expect(first).toEqual({ status: 'executed', value: 'sent' });
      expect(otherConnection).toMatchObject({ status: 'unknown', value: { automaticReplayBlocked: true } });
      expect(sameProcess).toEqual({ status: 'replayed', value: 'sent' });
      expect(await peer.run(params)).toEqual({ status: 'replayed', value: 'sent' });
      expect(await peer.run({ ...params, args: {} })).toMatchObject({ status: 'unknown' });
      expect(effect).toHaveBeenCalledTimes(1);
    } finally {
      other.close();
    }
  });

  it('blocks every waiter after a completion fault and never replays the side effect on restart', async () => {
    const effect = vi.fn(async () => 'sent');
    const params = call('uncertain', effect);
    db.db.exec(`CREATE TRIGGER reject_completion BEFORE UPDATE ON tool_execution_journal
      WHEN NEW.status = 'completed' BEGIN SELECT RAISE(ABORT, 'lost acknowledgement'); END`);
    const outcomes = await Promise.allSettled([journal.run(params), journal.run(params)]);
    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({ status: 'rejected', reason: {
        phase: 'completed', executionStatus: 'unknown', automaticReplayBlocked: true,
      } });
    }
    reopen();
    expect(hasUnresolvedToolIntent(db.db, 'bot')).toBe(true);
    expect(hasUnresolvedToolIntent(db.db, 'bot', 'request')).toBe(true);
    expect(hasUnresolvedToolIntent(db.db, 'bot', 'request:step-2')).toBe(true);
    expect(hasUnresolvedToolIntent(db.db, 'bot', 'req%')).toBe(false);
    expect(hasUnresolvedToolIntent(db.db, 'bot', 'requ_st')).toBe(false);
    expect(hasUnresolvedToolIntent(db.db, 'other')).toBe(false);
    expect(await journal.run(params)).toMatchObject({ status: 'unknown', value: { automaticReplayBlocked: true } });
    expect(effect).toHaveBeenCalledTimes(1);
  });

  it('migrates the old map atomically, guards unresolved rows and ignores a stale duplicate blob', async () => {
    const legacy: Record<string, ToolJournalRecord> = {};
    for (const state of ['completed', 'intent', 'deferred'] as const) {
      const { conversationId, turnId, toolCallId, toolName, args } = call(state);
      legacy[[conversationId, turnId, toolCallId].join('\0')] = {
        version: 1, conversationId, turnId, toolCallId, toolName, state,
        startedAtMs: 50, fingerprint: computeToolFingerprint(toolName, args),
        ...(state === 'completed' ? { result: 'old receipt', completedAtMs: 51 } : {}),
      };
    }
    db.setJsonScope('tool_execution_journal', legacy);
    db.db.exec(`CREATE TRIGGER bad_import BEFORE INSERT ON tool_execution_journal
      WHEN NEW.status = 'deferred' BEGIN SELECT RAISE(ABORT, 'import interrupted'); END`);
    expect(() => migrateLegacyToolJournal(db.db)).toThrow('import interrupted');
    expect(db.getJsonScope('tool_execution_journal', null)).toEqual(legacy);
    expect(db.db.prepare('SELECT count(*) FROM tool_execution_journal').pluck().get()).toBe(0);
    db.db.exec('DROP TRIGGER bad_import');
    reopen();
    expect(db.getJsonScope('tool_execution_journal', null)).toBeNull();
    const effect = vi.fn(async () => 'new receipt');
    expect(await journal.run(call('completed', effect))).toEqual({ status: 'replayed', value: 'old receipt' });
    expect(await journal.run(call('intent', effect))).toMatchObject({ status: 'unknown' });
    expect(await journal.run(call('deferred', effect))).toEqual({ status: 'executed', value: 'new receipt' });
    db.setJsonScope('tool_execution_journal', legacy);
    reopen();
    expect(await journal.run(call('deferred', effect))).toEqual({ status: 'replayed', value: 'new receipt' });
    expect(effect).toHaveBeenCalledTimes(1);
  });

  it('evicts only completed rows under churn and retains unresolved guards across clear and restart', async () => {
    const fail = async () => { throw new Error('lost acknowledgement'); };
    await expect(journal.run(call('unknown', fail))).rejects.toThrow('lost acknowledgement');
    await expect(journal.run({ ...call('paused', fail), isDeferred: () => true })).rejects.toThrow();
    await expect(journal.run({ ...call('older', fail), isDeferred: () => true })).rejects.toThrow();
    for (let i = 0; i < 1005; i++) await journal.run(call(String(i)));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1);
    try {
      expect(await journal.run(call('older'))).toMatchObject({ status: 'executed' });
    } finally {
      clock.mockRestore();
    }
    reopen();
    expect(await journal.run(call('older', fail))).toMatchObject({ status: 'replayed' });
    expect(db.db.prepare('SELECT count(*) FROM tool_execution_journal').pluck().get()).toBe(1002);
    expect(journal.getRecord('bot', 'request:step-2', '0')).toBeUndefined();
    expect(journal.getRecord('bot', 'request:step-2', '1004')?.state).toBe('completed');
    expect(journal.clearForConversation('bot')).toBe(1000);
    reopen();
    expect(journal.getRecord('bot', 'request:step-2', 'unknown')?.state).toBe('intent');
    expect(journal.getRecord('bot', 'request:step-2', 'paused')?.state).toBe('deferred');
    expect(await journal.run(call('unknown', fail))).toMatchObject({ status: 'unknown' });
    expect(await journal.run(call('paused'))).toMatchObject({ status: 'executed' });
  });
});
