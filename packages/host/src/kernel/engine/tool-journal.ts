/**
 * Durable/in-memory tool execution idempotency journal.
 * Prevents duplicate execution of side-effecting calls after crashes or replays
 * using canonical JSON SHA-256 argument fingerprinting and `intent` -> `completed` / `deferred` states.
 *
 * Ported and trimmed from `host/runtime/reliability/tool-journal.mjs`.
 */

import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { MAX_COMPLETED_CALLS, openToolJournal, type ToolJournalRecord } from '../../storage/repos/tool-journal.js';
export type { ToolJournalEntryState, ToolJournalRecord } from '../../storage/repos/tool-journal.js';

export interface ToolJournalStorage {
  readonly db: Database.Database;
}

export class ToolJournalPersistenceError extends Error {
  readonly code = 'TOOL_JOURNAL_PERSISTENCE_FAILED';
  readonly executionStatus: 'not_executed' | 'unknown';
  readonly automaticReplayBlocked: boolean;

  constructor(readonly phase: 'intent' | 'completed' | 'deferred', cause: unknown) {
    super(phase === 'intent'
      ? 'Failed to persist tool intent. The tool was not executed.'
      : 'Failed to persist tool outcome. Verify the external state before retrying.', { cause });
    this.name = 'ToolJournalPersistenceError';
    this.executionStatus = phase === 'intent' ? 'not_executed' : 'unknown';
    this.automaticReplayBlocked = phase !== 'intent';
  }
}

export interface UnknownOutcomeResult {
  executionStatus: 'unknown';
  automaticReplayBlocked: true;
  message: string;
}

export type ToolJournalRunResult<T> =
  | { status: 'executed'; value: T }
  | { status: 'replayed'; value: T }
  | { status: 'unknown'; value: UnknownOutcomeResult };

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const out: Record<string, unknown> = Object.create(null);
    for (const k of Object.keys(rec).sort()) {
      if (rec[k] !== undefined) out[k] = canonicalize(rec[k]);
    }
    return out;
  }
  return value;
}

export function computeToolFingerprint(toolName: string, args: unknown): string {
  const payload = JSON.stringify({ name: toolName, args: canonicalize(args ?? {}) });
  return createHash('sha256').update(payload).digest('hex');
}

function unknownOutcome(reason: string): UnknownOutcomeResult {
  return {
    executionStatus: 'unknown',
    automaticReplayBlocked: true,
    message:
      `Tool execution outcome is UNKNOWN. ${reason} ` +
      'This call was not automatically repeated. Inspect real state before deciding on a new action.',
  };
}

// Explicit no-storage mode is useful for standalone engine consumers. Never
// switch to it in response to a failed durable read or write.
function memoryJournal(): ReturnType<typeof openToolJournal> {
  const entries = new Map<string, ToolJournalRecord>();
  const completed = new Set<string>();
  const key = (r: ToolJournalRecord) => JSON.stringify([r.conversationId, r.turnId, r.toolCallId]);
  return {
    get: (...ids) => entries.get(JSON.stringify(ids)),
    claim(record) {
      const id = key(record);
      const current = entries.get(id);
      if (current && (current.state !== 'deferred' || current.fingerprint !== record.fingerprint)) return current;
      entries.set(id, record);
      return undefined;
    },
    settle(record) {
      const id = key(record);
      entries.set(id, record);
      if (record.state !== 'completed') return;
      completed.add(id);
      if (completed.size > MAX_COMPLETED_CALLS) {
        const oldest = completed.values().next().value!;
        completed.delete(oldest);
        entries.delete(oldest);
      }
    },
    clear(conversationId) {
      let removed = 0;
      for (const id of completed) {
        if (entries.get(id)?.conversationId === conversationId) {
          completed.delete(id);
          entries.delete(id);
          removed++;
        }
      }
      return removed;
    },
  };
}

export class ToolExecutionJournal {
  private readonly rows: ReturnType<typeof openToolJournal>;
  private readonly active = new Map<string, Promise<ToolJournalRunResult<unknown>>>();

  constructor(storage?: ToolJournalStorage) {
    this.rows = storage ? openToolJournal(storage.db) : memoryJournal();
  }

  getRecord(conversationId: string, turnId: string, toolCallId: string): ToolJournalRecord | undefined {
    return this.rows.get(conversationId, turnId, toolCallId);
  }

  /** Unresolved effects and pending approvals outlive ordinary conversation cleanup. */
  clearForConversation(conversationId: string): number {
    return this.rows.clear(conversationId);
  }

  private settle(record: ToolJournalRecord): void {
    try {
      this.rows.settle(record);
    } catch (cause) {
      // The committed intent still blocks replay, including after process death.
      throw new ToolJournalPersistenceError(record.state === 'deferred' ? 'deferred' : 'completed', cause);
    }
  }

  async run<T>(params: {
    conversationId: string;
    turnId: string;
    toolCallId: string;
    toolName: string;
    args: unknown;
    signal?: AbortSignal;
    isDeferred?: (err: unknown) => boolean;
    execute: () => Promise<T>;
  }): Promise<ToolJournalRunResult<T>> {
    const { conversationId, turnId, toolCallId, toolName } = params;
    const fingerprint = computeToolFingerprint(toolName, params.args);
    const activeKey = JSON.stringify([conversationId, turnId, toolCallId, fingerprint]);
    const running = this.active.get(activeKey);
    if (running) {
      // Wait for durable settlement too. A failed completion cannot look like
      // success to a concurrent caller that shared the original tool invocation.
      const result = await running;
      return result.status === 'unknown' ? result : { status: 'replayed', value: result.value as T };
    }

    const intent: ToolJournalRecord = {
      version: 1, conversationId, turnId, toolCallId, toolName, fingerprint,
      state: 'intent', startedAtMs: Date.now(),
    };
    let existing: ToolJournalRecord | undefined;
    try {
      existing = this.rows.claim(intent);
    } catch (cause) {
      throw new ToolJournalPersistenceError('intent', cause);
    }
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return { status: 'unknown', value: unknownOutcome('This tool-call ID already belongs to different arguments.') };
      }
      if (existing.state === 'completed') {
        const result = existing.result as UnknownOutcomeResult | undefined;
        if (result?.executionStatus === 'unknown' && result.automaticReplayBlocked === true) {
          return { status: 'unknown', value: result };
        }
        return { status: 'replayed', value: existing.result as T };
      }
      return { status: 'unknown', value: unknownOutcome('A prior execution started but has no durable completed result.') };
    }

    const op = Promise.resolve().then(async (): Promise<ToolJournalRunResult<T>> => {
      if (params.signal?.aborted) {
        const value = unknownOutcome('Cancellation was observed before invoking the tool body.');
        this.settle({ ...intent, state: 'completed', completedAtMs: Date.now(), result: value });
        return { status: 'unknown', value };
      }
      let value: T;
      try {
        value = await params.execute();
      } catch (err) {
        // Only a recognized pre-execution pause can be explicitly resumed.
        // Other failures may follow an outward effect, so keep the intent.
        this.settle({ ...intent, state: params.isDeferred?.(err) ? 'deferred' : 'intent' });
        throw err;
      }
      this.settle({ ...intent, state: 'completed', completedAtMs: Date.now(), result: value });
      return { status: 'executed', value };
    });
    this.active.set(activeKey, op);
    try {
      return await op;
    } finally {
      this.active.delete(activeKey);
    }
  }
}
